//! 发送引擎：解析线程 + 发送线程 + 共享状态。
//!
//! 分工严格：解析线程负责一切「想」的事（取行、剥前缀、解码、改字节），
//! 发送线程只负责「发」—— 定时、`sendto`、记录。
//! 发送线程里没有解析、没有加锁、没有堆分配，因为微秒级节拍下任何一项都会变成抖动。

pub mod clock;
pub mod pipeline;
pub mod ring;
pub mod sender;

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

use parking_lot::Mutex;
use serde::Serialize;
use thiserror::Error;

use crate::config::SendConfig;
use crate::filter::{CompiledFilter, FilterError};
use crate::log::LogSink;
use crate::mutate::{CompiledMutations, MutateError, Span, SpanSet};
use crate::net::{Channel, NetError};
use crate::source::DataSource;
use ring::Ring;

// 运行状态。用 u8 原子量表示，发送线程每帧都要读。
pub const S_IDLE: u8 = 0;
pub const S_RUNNING: u8 = 1;
pub const S_PAUSED: u8 = 2;
pub const S_STOPPING: u8 = 3;
pub const S_FINISHED: u8 = 4;

pub fn state_name(s: u8) -> &'static str {
    match s {
        S_RUNNING => "running",
        S_PAUSED => "paused",
        S_STOPPING => "stopping",
        S_FINISHED => "finished",
        _ => "idle",
    }
}

/// 发送视图里展示的最近帧数量。高频发送时界面本来就只能采样。
const RECENT_CAP: usize = 1000;

/// 轮询只传摘要，完整字节在查看或复制时按需读取。
const RECENT_BYTES: usize = 256;
const RECENT_MEMORY_BYTES: usize = 8 * 1024 * 1024;
static NEXT_FRAME_ID: AtomicU64 = AtomicU64::new(1);

/// 抖动统计的样本窗口
const JITTER_CAP: usize = 4096;

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("目标带宽至少为 0.001 Mbps")]
    InvalidBandwidth,
    #[error("尚未打开文件")]
    NoFile,

    #[error("正在发送，请先停止")]
    Busy,

    #[error(transparent)]
    Net(#[from] NetError),

    #[error("起始行 {start} 大于结束行 {end}")]
    BadRange { start: u64, end: u64 },

    #[error("起始行 {0} 超出文件行数")]
    StartBeyondEof(u64),

    #[error("文件在打开后被修改，请重新打开")]
    FileChanged,

    #[error("筛选规则有误：{0}")]
    Filter(#[from] FilterError),

    #[error("修改规则有误：{0}")]
    Mutate(#[from] MutateError),
}

#[derive(Default)]
pub struct Stats {
    pub sent_frames: AtomicU64,
    pub sent_bytes: AtomicU64,
    /// 内核发送缓冲满而丢弃的帧数。必须单独计数 ——
    /// UDP 不会告诉任何人这件事，不显式暴露使用者就会以为全发出去了。
    pub dropped_buffer_full: AtomicU64,
    pub refused: AtomicU64,
    pub io_errors: AtomicU64,
    /// 超过 UDP 单包上限而跳过的帧数
    pub oversize: AtomicU64,
    pub parsed_frames: AtomicU64,
    pub skipped_lines: AtomicU64,
    /// 解析成功但被筛选规则排除的行数
    pub filtered_out: AtomicU64,
    /// 修改规则在执行期遇到的问题次数（偏移越界、负偏移导致的区间冲突）
    pub mutation_issues: AtomicU64,
    /// 解析线程当前读到的行号，1-based
    pub current_line: AtomicU64,
    pub loops_done: AtomicU64,
}

/// 发送视图用的单帧快照
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SentFrame {
    /// 进程内唯一，循环发送同一行时也能准确定位当时发出的字节。
    pub id: u64,
    pub line_no: u32,
    /// 实际发出的总字节数
    pub len: u32,
    /// 最近帧列表为摘要；单帧查询返回完整内容。
    pub bytes: Vec<u8>,
    pub at: u64,
    /// 被修改规则改动过的字节区段
    pub spans: Vec<Span>,
}

pub(crate) const MAX_PREVIEW_FRAMES: usize = 200;

/// 显示中的短帧和下一批即将显示的短帧。保存在任务之外，停止和重启期间仍可按 ID 取回。
pub(crate) type DisplayedFrames = BTreeMap<u64, SentFrame>;

pub(crate) fn frame_previews<'a>(
    frames: impl DoubleEndedIterator<Item = &'a SentFrame> + ExactSizeIterator,
    limit: usize,
    preview_bytes: Option<usize>,
    mut displayed: Option<&mut DisplayedFrames>,
) -> Vec<SentFrame> {
    let width = preview_bytes.unwrap_or(RECENT_BYTES).min(RECENT_BYTES);
    frames
        .rev()
        .take(limit)
        .rev()
        .map(|frame| {
            let len = frame.bytes.len();
            if width < len && len <= RECENT_BYTES {
                if let Some(cache) = displayed.as_deref_mut() {
                    cache.entry(frame.id).or_insert_with(|| frame.clone());
                }
            }
            SentFrame {
                bytes: frame.bytes[..len.min(width)].to_vec(),
                spans: frame.spans.clone(),
                ..*frame
            }
        })
        .collect()
}

struct RecentFrames {
    frames: VecDeque<SentFrame>,
    bytes: usize,
}

#[derive(Default)]
pub struct Jitter {
    samples: VecDeque<u64>,
}

impl Jitter {
    fn push(&mut self, us: u64) {
        if self.samples.len() >= JITTER_CAP {
            self.samples.pop_front();
        }
        self.samples.push_back(us);
    }

    /// 返回 (p50, p99)，单位微秒
    fn percentiles(&self) -> (u64, u64) {
        if self.samples.is_empty() {
            return (0, 0);
        }
        let mut v: Vec<u64> = self.samples.iter().copied().collect();
        v.sort_unstable();
        let at = |p: f64| v[((v.len() - 1) as f64 * p).round() as usize];
        (at(0.50), at(0.99))
    }

    /// 时序带要画的最近样本
    fn tail(&self, n: usize) -> Vec<u64> {
        self.samples.iter().rev().take(n).rev().copied().collect()
    }
}

pub struct Shared {
    pub rates: crate::rates::Shared,
    pub state: AtomicU8,
    /// 单步信用。暂停状态下每有一点信用，发送线程就放一帧出去。
    pub step_credits: AtomicI64,
    /// 解析线程已把该发的都发完了
    pub producer_done: AtomicBool,
    pub stats: Stats,
    pub ring: Ring,
    pub log: Arc<LogSink>,
    recent: Mutex<RecentFrames>,
    pub jitter: Mutex<Jitter>,
    pub target_desc: String,
    pub waiting_for_client: AtomicBool,
    pub interval_us: u64,
    pub target_kbps: Option<u32>,
}

impl Shared {
    #[inline]
    pub fn state(&self) -> u8 {
        self.state.load(Ordering::Acquire)
    }

    #[inline]
    pub fn stopping(&self) -> bool {
        self.state() == S_STOPPING
    }

    /// 记录一帧已发出。
    ///
    /// 快照用 `try_lock`：界面正在读的时候直接跳过这一帧，
    /// 绝不让发送线程为了记录而阻塞。反正高频下界面本来就是采样显示。
    /// `interval_us` 为 `None` 表示单步发送 —— 那种间隔不代表节拍能力，不计入抖动统计。
    pub fn record_sent(
        &self,
        line_no: u32,
        data: &[u8],
        spans: &SpanSet,
        at: u64,
        interval_us: Option<u64>,
    ) {
        self.stats.sent_frames.fetch_add(1, Ordering::Relaxed);
        self.stats
            .sent_bytes
            .fetch_add(data.len() as u64, Ordering::Relaxed);

        if let Some(mut r) = self.recent.try_lock() {
            while r.frames.len() >= RECENT_CAP || r.bytes + data.len() > RECENT_MEMORY_BYTES {
                let Some(old) = r.frames.pop_front() else {
                    break;
                };
                r.bytes -= old.bytes.len();
            }
            r.bytes += data.len();
            r.frames.push_back(SentFrame {
                id: NEXT_FRAME_ID.fetch_add(1, Ordering::Relaxed),
                line_no,
                len: data.len() as u32,
                bytes: data.to_vec(),
                at,
                spans: spans.as_slice().to_vec(),
            });
        }

        if let Some(us) = interval_us {
            if let Some(mut j) = self.jitter.try_lock() {
                j.push(us);
            }
        }
    }
}

/// 一次轮询返回给界面的完整状态
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub state: String,
    pub sent_frames: u64,
    pub sent_bytes: u64,
    pub dropped_buffer_full: u64,
    pub refused: u64,
    pub io_errors: u64,
    pub oversize: u64,
    pub parsed_frames: u64,
    pub skipped_lines: u64,
    pub filtered_out: u64,
    pub mutation_issues: u64,
    pub current_line: u64,
    pub loops_done: u64,
    pub pending: usize,
    pub jitter_p50_us: u64,
    pub jitter_p99_us: u64,
    /// 时序带要画的最近帧间隔样本
    pub recent_intervals: Vec<u64>,
    pub waiting_for_client: bool,
    pub target_desc: String,
    pub interval_us: u64,
    pub target_kbps: Option<u32>,
}

pub struct Engine {
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

impl Engine {
    pub(crate) fn rate_history(&self) -> crate::rates::Shared {
        self.shared.rates.clone()
    }
    /// 启动一次发送任务。
    pub fn start(
        source: Arc<DataSource>,
        cfg: SendConfig,
        log: Arc<LogSink>,
    ) -> Result<Self, EngineError> {
        Self::start_with_channel(source, cfg, log, None)
    }
    pub(crate) fn start_with_channel(
        source: Arc<DataSource>,
        cfg: SendConfig,
        log: Arc<LogSink>,
        prepared: Option<Channel>,
    ) -> Result<Self, EngineError> {
        // mmap 期间文件被外部截断会触发 SIGBUS，进程直接崩溃，
        // 常规错误处理兜不住，只能在开始前主动复检。
        source
            .verify_unchanged()
            .map_err(|_| EngineError::FileChanged)?;

        let line_count = source.line_count() as u64;
        let start = cfg.pacing.start_line.max(1);
        let end = if cfg.pacing.end_line == 0 {
            line_count
        } else {
            cfg.pacing.end_line.min(line_count)
        };

        if start > line_count {
            return Err(EngineError::StartBeyondEof(start));
        }
        if start > end {
            return Err(EngineError::BadRange { start, end });
        }

        // 规则在这里编译一次：十六进制转字节、掩码长度校验都在启动时做完，
        // 之后每帧的判定只剩比较。配置有误也在这一刻就报出来，而不是发到一半才炸。
        let filter = CompiledFilter::compile(&cfg.filter, &cfg.parse.prefix)?;
        let mutations = CompiledMutations::compile(&cfg.mutate, &cfg.parse.prefix)?;

        let target_kbps = (cfg.pacing.mode == crate::config::PacingMode::Bandwidth)
            .then_some(cfg.pacing.target_kbps);
        if target_kbps == Some(0) {
            return Err(EngineError::InvalidBandwidth);
        }
        let channel = match prepared {
            Some(c) => c,
            None => Channel::open(&cfg.target)?,
        };
        let target_desc = channel.description();

        log.info(format!("开始发送 · {target_desc}"));
        if let Some(local) = channel.local_addr() {
            log.info(format!("本地端口 {local}"));
        }
        let tempo = match target_kbps {
            Some(kbps) => format!("目标载荷带宽 {} Mbps", f64::from(kbps) / 1000.0),
            None => format!("间隔 {}μs", cfg.pacing.interval_us),
        };
        log.info(format!(
            "行范围 {start} ~ {end}，{tempo}{}",
            if cfg.pacing.high_precision {
                "，高精度模式"
            } else {
                ""
            }
        ));

        let shared = Arc::new(Shared {
            rates: Default::default(),
            state: AtomicU8::new(S_RUNNING),
            step_credits: AtomicI64::new(0),
            producer_done: AtomicBool::new(false),
            stats: Stats::default(),
            ring: Ring::default(),
            log: log.clone(),
            recent: Mutex::new(RecentFrames {
                frames: VecDeque::with_capacity(RECENT_CAP),
                bytes: 0,
            }),
            jitter: Mutex::new(Jitter::default()),
            target_desc,
            waiting_for_client: AtomicBool::new(matches!(channel, Channel::Listening(_))),
            interval_us: cfg.pacing.interval_us,
            target_kbps,
        });

        let mut threads = Vec::with_capacity(2);
        threads.push(pipeline::spawn(
            shared.clone(),
            source,
            cfg.clone(),
            filter,
            mutations,
            start,
            end,
        ));
        threads.push(sender::spawn(shared.clone(), channel, cfg.pacing.clone()));

        Ok(Engine { shared, threads })
    }

    pub fn pause(&self) {
        let _ = self.shared.state.compare_exchange(
            S_RUNNING,
            S_PAUSED,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }

    pub fn resume(&self) {
        let _ = self.shared.state.compare_exchange(
            S_PAUSED,
            S_RUNNING,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
    }

    /// 单步：暂停状态下放一帧出去
    pub fn step(&self) {
        self.shared.step_credits.fetch_add(1, Ordering::AcqRel);
    }

    pub fn stop(&self) {
        self.shared.state.store(S_STOPPING, Ordering::Release);
    }

    /// 停止并等待两个线程收尾，交出最后一批完整帧供停止后查看。
    pub fn shutdown(mut self) -> Vec<SentFrame> {
        self.stop();
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
        self.shared.ring.drain();
        self.shared.log.info(format!(
            "停止发送 · 共发出 {} 帧",
            self.shared.stats.sent_frames.load(Ordering::Relaxed)
        ));
        self.shared.recent.lock().frames.drain(..).collect()
    }

    pub fn snapshot(&self) -> EngineSnapshot {
        let s = &self.shared.stats;
        let (p50, p99) = {
            let j = self.shared.jitter.lock();
            j.percentiles()
        };
        let recent_intervals = {
            let j = self.shared.jitter.lock();
            j.tail(200)
        };

        EngineSnapshot {
            state: state_name(self.shared.state()).to_string(),
            sent_frames: s.sent_frames.load(Ordering::Relaxed),
            sent_bytes: s.sent_bytes.load(Ordering::Relaxed),
            dropped_buffer_full: s.dropped_buffer_full.load(Ordering::Relaxed),
            refused: s.refused.load(Ordering::Relaxed),
            io_errors: s.io_errors.load(Ordering::Relaxed),
            oversize: s.oversize.load(Ordering::Relaxed),
            parsed_frames: s.parsed_frames.load(Ordering::Relaxed),
            skipped_lines: s.skipped_lines.load(Ordering::Relaxed),
            filtered_out: s.filtered_out.load(Ordering::Relaxed),
            mutation_issues: s.mutation_issues.load(Ordering::Relaxed),
            current_line: s.current_line.load(Ordering::Relaxed),
            loops_done: s.loops_done.load(Ordering::Relaxed),
            pending: self.shared.ring.pending(),
            jitter_p50_us: p50,
            jitter_p99_us: p99,
            recent_intervals,
            target_desc: self.shared.target_desc.clone(),
            waiting_for_client: self.shared.waiting_for_client.load(Ordering::Acquire),
            interval_us: self.shared.interval_us,
            target_kbps: self.shared.target_kbps,
        }
    }

    /// 最近发出的若干帧，供发送视图展示
    pub fn recent_frames(&self, limit: usize) -> Vec<SentFrame> {
        self.recent_previews(limit, None, None)
    }

    pub(crate) fn recent_previews(
        &self,
        limit: usize,
        preview_bytes: Option<usize>,
        displayed: Option<&mut DisplayedFrames>,
    ) -> Vec<SentFrame> {
        let r = self.shared.recent.lock();
        frame_previews(r.frames.iter(), limit, preview_bytes, displayed)
    }

    /// 完整的已发送快照，包含发送当时的序号、时间戳和校验值。
    pub fn sent_frame(&self, id: u64) -> Option<SentFrame> {
        self.shared
            .recent
            .lock()
            .frames
            .iter()
            .find(|f| f.id == id)
            .cloned()
    }

    pub fn is_finished(&self) -> bool {
        matches!(self.shared.state(), S_FINISHED | S_IDLE)
    }
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("state", &state_name(self.shared.state()))
            .field(
                "sent_frames",
                &self.shared.stats.sent_frames.load(Ordering::Relaxed),
            )
            .field("target", &self.shared.target_desc)
            .finish()
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.stop();
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_cache_keeps_complete_frames_with_bounded_memory() {
        let shared = Shared {
            rates: Default::default(),
            state: AtomicU8::new(S_RUNNING),
            step_credits: AtomicI64::new(0),
            producer_done: AtomicBool::new(false),
            stats: Stats::default(),
            ring: Ring::new(1, 1),
            log: Arc::new(LogSink::default()),
            recent: Mutex::new(RecentFrames {
                frames: VecDeque::new(),
                bytes: 0,
            }),
            jitter: Mutex::new(Jitter::default()),
            target_desc: String::new(),
            waiting_for_client: AtomicBool::new(false),
            interval_us: 0,
            target_kbps: None,
        };
        for _ in 0..RECENT_CAP + 1 {
            shared.record_sent(1, &[0xAA], &SpanSet::default(), 123, None);
        }
        {
            let cache = shared.recent.lock();
            assert_eq!(cache.frames.len(), RECENT_CAP);
            assert_eq!(cache.bytes, RECENT_CAP);
            assert_ne!(cache.frames[0].id, cache.frames[1].id);
        }
        let data = vec![0xAB; crate::net::udp::MAX_UDP_PAYLOAD];
        for _ in 0..RECENT_MEMORY_BYTES / data.len() + 1 {
            shared.record_sent(1, &data, &SpanSet::default(), 123, None);
        }
        let cache = shared.recent.lock();
        assert!(cache.bytes <= RECENT_MEMORY_BYTES, "完整快照不能无限增长");
        assert_eq!(cache.frames.back().unwrap().bytes, data);
        assert_eq!(
            cache.bytes,
            cache.frames.iter().map(|f| f.bytes.len()).sum::<usize>()
        );
    }
}
