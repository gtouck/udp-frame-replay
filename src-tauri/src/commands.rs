//! Tauri 命令层：前端与引擎之间的边界。

use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::config::{FilterConfig, ParseConfig, Profile, SendConfig, TextEncoding};
use crate::engine::{frame_preview, Engine, EngineSnapshot, SentFrame};
use crate::filter::CompiledFilter;
use crate::guess::Guess;
use crate::log::{ErrorGroup, LogEntry};
use crate::net::{list_interfaces, InterfaceInfo};
use crate::parse::{self, ParseErrorKind};
use crate::preflight::{self, Problem};
use crate::source::{DataSource, FileInfo};
use crate::state::AppState;

/// 单次预览请求的行数上限，避免一次拉取拖垮 IPC
const MAX_PREVIEW_LINES: usize = 1000;

/// 单个片段的展示字符数上限，防止病态超长行拖死渲染
const MAX_SEGMENT_CHARS: usize = 4096;

/// 一行的预览标注。
///
/// 返回切好的三段文本而非字节偏移 —— Rust 用 UTF-8 字节偏移、JS 用 UTF-16 码元索引，
/// 传偏移过去必然在汉字上错位。传片段则前端直接渲染三个 span，没有索引换算。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinePreview {
    /// 1-based 行号
    pub line_no: u32,
    /// 被丢弃的前缀
    pub prefix: String,
    /// 被采用的数据体
    pub data: String,
    /// 尾部被忽略的内容（如注释）
    pub trailing: String,
    /// 解码后的字节数
    pub byte_len: u32,
    /// 展示内容是否被截断
    pub truncated: bool,
    /// 被筛选规则排除（解析没问题，但不会发出去）
    pub filtered: bool,
    pub error: Option<ParseErrorKind>,
    pub error_msg: Option<String>,
}

/// 按字符边界安全截断
fn clip(s: &str) -> (String, bool) {
    if s.chars().count() <= MAX_SEGMENT_CHARS {
        return (s.to_string(), false);
    }
    let end = s
        .char_indices()
        .nth(MAX_SEGMENT_CHARS)
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    (s[..end].to_string(), true)
}

#[tauri::command]
pub fn open_file(path: String, state: State<'_, AppState>) -> Result<FileInfo, String> {
    let src = DataSource::open(std::path::Path::new(&path)).map_err(|e| e.to_string())?;
    let info = src.info();
    state.log.info(format!(
        "已打开 {} · {} 行 · 索引占用 {} KB",
        info.path,
        info.line_count,
        info.index_memory_bytes / 1024
    ));
    *state.source.write() = Some(Arc::new(src));
    Ok(info)
}

#[tauri::command]
pub fn close_file(state: State<'_, AppState>) {
    *state.source.write() = None;
}

#[tauri::command]
pub fn file_info(state: State<'_, AppState>) -> Option<FileInfo> {
    state.source.read().as_ref().map(|s| s.info())
}

/// 复制时读取完整原文，不受预览片段长度限制。
#[tauri::command]
pub fn source_line(
    path: String,
    line_no: usize,
    encoding: TextEncoding,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let guard = state.source.read();
    let src = guard.as_ref().ok_or("尚未打开文件")?;
    if src.info().path != path {
        return Err("文件已切换，请重新选择要复制的行".into());
    }
    src.verify_unchanged().map_err(|e| e.to_string())?;
    line_no
        .checked_sub(1)
        .and_then(|i| src.line_text(i, encoding))
        .map(|s| s.into_owned())
        .ok_or_else(|| "该行不存在，请重新选择".into())
}

/// 取 `[start, start+count)` 行的解析预览（`start` 为 0-based 行号）。
#[tauri::command]
pub fn preview(
    start: usize,
    count: usize,
    config: ParseConfig,
    filter: FilterConfig,
    state: State<'_, AppState>,
) -> Result<Vec<LinePreview>, String> {
    let guard = state.source.read();
    let src = guard.as_ref().ok_or("尚未打开文件")?;

    // 规则写到一半时会有非法的十六进制，那不是错误，只是还没写完 ——
    // 预览退回「不筛选」，等规则写完整了自然就生效了
    let compiled = CompiledFilter::compile(&filter, &config.prefix).ok();

    let count = count.min(MAX_PREVIEW_LINES);
    let end = (start + count).min(src.line_count());
    if start >= end {
        return Ok(Vec::new());
    }

    let mut out = Vec::with_capacity(end - start);
    let mut buf: Vec<u8> = Vec::with_capacity(1024);

    for i in start..end {
        let text = match src.line_text(i, config.encoding) {
            Some(t) => t,
            None => break,
        };

        let (spans, err) = parse::parse_line(&text, &config, &mut buf);

        let filtered = err.is_none()
            && compiled
                .as_ref()
                .is_some_and(|f| !f.is_empty() && !f.accepts(&text, &buf));

        let (prefix, t1) = clip(&text[..spans.data_start]);
        let (data, t2) = clip(&text[spans.data_start..spans.data_end]);
        let (trailing, t3) = clip(&text[spans.data_end..]);

        out.push(LinePreview {
            line_no: (i + 1) as u32,
            prefix,
            data,
            trailing,
            byte_len: buf.len() as u32,
            truncated: t1 || t2 || t3,
            filtered,
            error: err,
            error_msg: err.map(|e| e.message().to_string()),
        });
    }

    Ok(out)
}

// ── 网络 ────────────────────────────────────────────────────

#[tauri::command]
pub fn network_interfaces() -> Vec<InterfaceInfo> {
    list_interfaces()
}

// ── 发送控制 ────────────────────────────────────────────────

#[tauri::command]
pub async fn start_send(config: SendConfig, app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || start_engine(config, &app.state::<AppState>()))
        .await
        .map_err(|e| e.to_string())?
}

fn start_engine(config: SendConfig, state: &AppState) -> Result<(), String> {
    let _start = state.start_gate.try_lock().ok_or("正在启动发送")?;
    let source = state.source.read().clone().ok_or("尚未打开文件")?;
    let prepared = if matches!(config.target.kind, crate::config::TargetKind::Tcp { .. }) {
        if state
            .engine
            .lock()
            .as_ref()
            .is_some_and(|e| !e.is_finished())
        {
            return Err("正在发送，请先停止".into());
        }
        let channel =
            crate::net::Channel::open(&config.target).map_err(|e| format!("TCP 连接失败：{e}"))?;
        if !state
            .source
            .read()
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &source))
        {
            return Err("连接期间数据文件已切换，请重新开始发送".into());
        }
        Some(channel)
    } else {
        None
    };
    let mut slot = state.engine.lock();

    // 上一次跑完的引擎留在槽里，先收干净再启动新的
    if let Some(existing) = slot.as_ref() {
        if !existing.is_finished() {
            return Err("正在发送，请先停止".into());
        }
        if let Some(old) = slot.take() {
            old.shutdown();
        }
    }

    let engine =
        Engine::start_with_channel(source, config, state.log.clone(), prepared).map_err(|e| {
            let msg = e.to_string();
            state.log.error(format!("启动失败：{msg}"));
            msg
        })?;

    *state.sender_rates.lock() = engine.rate_history();
    *slot = Some(engine);
    state.stopped_frames.lock().clear();
    Ok(())
}

#[tauri::command]
pub fn pause_send(state: State<'_, AppState>) {
    if let Some(e) = state.engine.lock().as_ref() {
        e.pause();
    }
}

#[tauri::command]
pub fn resume_send(state: State<'_, AppState>) {
    if let Some(e) = state.engine.lock().as_ref() {
        e.resume();
    }
}

/// 单步：暂停状态下放一帧出去，用于逐帧核对规则
#[tauri::command]
pub fn step_send(state: State<'_, AppState>) {
    if let Some(e) = state.engine.lock().as_ref() {
        e.step();
    }
}

#[tauri::command]
pub fn stop_send(state: State<'_, AppState>) {
    let mut engine = state.engine.lock();
    if let Some(e) = engine.take() {
        *state.stopped_frames.lock() = e.shutdown();
    }
}

#[tauri::command]
pub fn sender_rates(state: State<'_, AppState>) -> crate::rates::History {
    state.sender_rates.lock().lock().clone()
}

#[tauri::command]
pub fn engine_status(state: State<'_, AppState>) -> Option<EngineSnapshot> {
    state.engine.lock().as_ref().map(|e| e.snapshot())
}

#[tauri::command]
pub fn recent_frames(limit: usize, state: State<'_, AppState>) -> Vec<SentFrame> {
    let limit = limit.min(200);
    let engine = state.engine.lock();
    if let Some(e) = engine.as_ref() {
        return e.recent_frames(limit);
    }
    // 停止可能刚好落在状态与帧列表两次轮询之间，继续返回最后的摘要。
    state
        .stopped_frames
        .lock()
        .iter()
        .rev()
        .take(limit)
        .rev()
        .map(frame_preview)
        .collect()
}

#[tauri::command]
pub fn sent_frame(id: u64, state: State<'_, AppState>) -> Result<SentFrame, String> {
    state
        .engine
        .lock()
        .as_ref()
        .and_then(|e| e.sent_frame(id))
        .or_else(|| {
            state
                .stopped_frames
                .lock()
                .iter()
                .find(|f| f.id == id)
                .cloned()
        })
        .ok_or_else(|| "该帧已移出缓存，请暂停发送后重新选择".into())
}

// ── 日志 ────────────────────────────────────────────────────

/// 按序号增量拉取，避免每次轮询都搬运整个日志
#[tauri::command]
pub fn log_entries(after: u64, limit: usize, state: State<'_, AppState>) -> Vec<LogEntry> {
    state.log.entries_after(after, limit.min(2000))
}

#[tauri::command]
pub fn error_groups(state: State<'_, AppState>) -> Vec<ErrorGroup> {
    state.log.error_groups()
}

#[tauri::command]
pub fn clear_log(state: State<'_, AppState>) {
    state.log.clear();
}

// ── 预检 ────────────────────────────────────────────────────

/// 检查整套配置，一次返回全部问题。界面在配置变动时随时调用。
#[tauri::command]
pub async fn preflight_check(
    config: SendConfig,
    state: State<'_, AppState>,
) -> Result<Vec<Problem>, String> {
    let active = state
        .engine
        .lock()
        .as_ref()
        .is_some_and(|e| !e.is_finished());
    let source = state.source.read().clone();
    tauri::async_runtime::spawn_blocking(move || {
        preflight::check(&config, source.as_deref(), active)
    })
    .await
    .map_err(|e| e.to_string())
}

// ── 配置档 ──────────────────────────────────────────────────

#[tauri::command]
pub fn save_profile(
    path: String,
    name: String,
    config: SendConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let profile = Profile::new(name, config);
    let text = serde_json::to_string_pretty(&profile).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("写入 {path} 失败：{e}"))?;
    state.log.info(format!("已保存配置档 {path}"));
    Ok(())
}

/// 程序所在目录。
///
/// 前端拿它当存取配置档的默认路径 —— 便携版里配置就该躺在程序旁边，
/// 而不是每次弹窗都从「文档」开始翻。
#[tauri::command]
pub fn app_dir() -> String {
    crate::portable::app_dir().to_string_lossy().into_owned()
}

#[tauri::command]
pub fn load_profile(path: String, state: State<'_, AppState>) -> Result<Profile, String> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取 {path} 失败：{e}"))?;
    let profile: Profile =
        serde_json::from_str(&text).map_err(|e| format!("{path} 不是有效的配置档：{e}"))?;
    state
        .log
        .info(format!("已载入配置档 {} · {}", profile.name, path));
    Ok(profile)
}

/// 按当前文件的内容推测解析规则。没打开文件、或者怎么切都解不出数据时返回 `None`。
#[tauri::command]
pub fn guess_parse(config: ParseConfig, state: State<'_, AppState>) -> Option<Guess> {
    let guard = state.source.read();
    crate::guess::guess_parse(guard.as_ref()?, &config)
}
