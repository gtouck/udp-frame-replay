mod contract;
mod native;
mod records;
mod worker;

#[cfg(test)]
mod tests;

use std::{
    sync::Arc,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use parking_lot::{Condvar, Mutex};
use serde_json::Value;
use tokio::sync::{oneshot, watch};

use self::{
    contract::*,
    native::{Backend, Native},
    records::{Entry, Origin, RecordRing, SerialView, SysEvent},
};

trait Clock: Send + Sync {
    fn now(&self) -> Duration;
    fn at_ms(&self) -> i64;
}

struct RealClock(Instant);

impl Clock for RealClock {
    fn now(&self) -> Duration {
        self.0.elapsed()
    }

    fn at_ms(&self) -> i64 {
        const DATE_LIMIT_MS: u128 = 8_640_000_000_000_000;
        match SystemTime::now().duration_since(UNIX_EPOCH) {
            Ok(elapsed) => elapsed.as_millis().min(DATE_LIMIT_MS) as i64,
            Err(error) => -(error.duration().as_millis().min(DATE_LIMIT_MS) as i64),
        }
    }
}

pub(crate) struct SerialManager {
    state: Mutex<State>,
    changed: Condvar,
    list_gate: Mutex<()>,
    backend: Box<dyn Backend>,
    clock: Arc<dyn Clock>,
}

impl Default for SerialManager {
    fn default() -> Self {
        Self::new(Box::new(Native), Arc::new(RealClock(Instant::now())))
    }
}

type WriteResult = Result<WriteReceipt, SerialError>;

struct Manual {
    data: Vec<u8>,
    done: oneshot::Sender<WriteResult>,
}

enum Slot {
    Pending(Manual),
    Writing(Origin),
}

struct RepeatTask {
    info: RepeatInfo,
    data: Arc<[u8]>,
    due: Duration,
    done: watch::Sender<Option<SerialStatus>>,
}

#[derive(Default)]
struct State {
    status: SerialStatus,
    records: RecordRing,
    last_repeat_id: Option<U64>,
    latest_repeat_id: U64,
    repeat: Option<RepeatTask>,
    slot: Option<Slot>,
    fault_on_close: bool,
    exit: ExitGate,
}

impl State {
    fn snapshot(&self) -> SerialStatus {
        SerialStatus {
            repeat: self.repeat.as_ref().map(|task| task.info),
            ..self.status.clone()
        }
    }

    fn require_session(&self, id: U64, stage: Stage) -> Result<(), SerialError> {
        id.require_id(stage, "会话号")?;
        if self.status.session_id != Some(id) {
            return Err(self.error(Code::Stale, stage, "会话已变更"));
        }
        Ok(())
    }

    fn require_slot(&self, id: U64, stage: Stage) -> Result<&SerialConfig, SerialError> {
        self.require_session(id, stage)?;
        if self.status.phase != Phase::Open || self.exit != ExitGate::Running {
            return Err(self.error(Code::NotOpen, stage, "串口未打开"));
        }
        if stage == Stage::Write && self.slot.is_some() {
            return Err(self.error(Code::Busy, stage, "写者正忙"));
        }
        if stage == Stage::Repeat && self.repeat.is_some() {
            return Err(self.error(Code::Busy, stage, "定时发送尚未结束"));
        }
        Ok(self.status.config.as_ref().expect("打开态需要线路配置"))
    }

    fn error(&self, code: Code, stage: Stage, message: impl Into<String>) -> SerialError {
        let port = self
            .status
            .config
            .as_ref()
            .map(|config| config.port.port_name.as_str());
        SerialError::new(code, stage, port, message)
    }

    fn push(&mut self, at_ms: i64, entry: Entry<'_>) {
        self.records.push(&mut self.status, at_ms, entry);
    }

    fn sys(&mut self, at_ms: i64, event: SysEvent, note: Option<&str>) {
        self.push(at_ms, Entry::Sys(event, note));
    }

    fn stop_repeat(&mut self, at_ms: i64) {
        if let Some(task) = self.repeat.as_mut() {
            if task.info.state == RepeatState::Running {
                task.info.state = RepeatState::Stopping;
                self.sys(at_ms, SysEvent::RepeatStopping, None);
            }
            if !matches!(self.slot, Some(Slot::Writing(Origin::Repeat))) {
                self.end_repeat(at_ms);
            }
        }
    }

    fn end_repeat(&mut self, at_ms: i64) {
        if let Some(task) = self.repeat.take() {
            self.sys(at_ms, SysEvent::RepeatStopped, None);
            task.done.send_replace(Some(self.snapshot()));
        }
    }

    fn begin_close(&mut self, at_ms: i64, error: Option<SerialError>) {
        if matches!(self.status.phase, Phase::Opening | Phase::Open) {
            self.status.phase = Phase::Closing;
            if let Some(error) = error {
                self.fault_on_close = true;
                self.status.last_error = Some(error);
            }
            self.sys(at_ms, SysEvent::Closing, None);
            self.stop_repeat(at_ms);
        }
    }

    fn fault(&mut self, at_ms: i64, error: SerialError) {
        self.status.phase = Phase::Faulted;
        self.sys(at_ms, SysEvent::Faulted, Some(&error.message));
        self.status.last_error = Some(error);
    }
}

enum StopReply {
    Ready(Box<SerialStatus>),
    Waiting(watch::Receiver<Option<SerialStatus>>),
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum ExitGate {
    #[default]
    Running,
    Waiting,
    Released,
    Exiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExitAction {
    Proceed,
    Prevent,
    WaitUntil(Duration),
}

impl SerialManager {
    fn new(backend: Box<dyn Backend>, clock: Arc<dyn Clock>) -> Self {
        Self {
            state: Mutex::default(),
            changed: Condvar::new(),
            list_gate: Mutex::default(),
            backend,
            clock,
        }
    }

    fn list_ports(&self) -> Result<Vec<PortInfo>, SerialError> {
        let _scan = self.list_gate.lock();
        if self.state.lock().exit != ExitGate::Running {
            return Err(SerialError::new(
                Code::Busy,
                Stage::List,
                None,
                "应用正在退出",
            ));
        }
        self.scan_ports()
    }

    fn scan_ports(&self) -> Result<Vec<PortInfo>, SerialError> {
        let mut ports = self.backend.list()?;
        native::sort_ports(&mut ports);
        Ok(ports)
    }

    fn open(self: &Arc<Self>, request: OpenRequest) -> Result<SerialStatus, SerialError> {
        let OpenRequest {
            expected_session_id,
            config,
        } = request;
        let name = &config.port.port_name;
        let error = |code, message| SerialError::new(code, Stage::Open, Some(name), message);
        if let Some(id) = expected_session_id {
            id.require_id(Stage::Open, "预期会话号")?;
        }
        config.validate()?;
        let mut state = self.state.lock();
        if state.status.phase.is_active() || state.exit != ExitGate::Running {
            return Err(error(Code::Busy, "已有串口作业正在运行或回收"));
        }
        if expected_session_id != state.status.session_id {
            return Err(error(Code::Stale, "会话已变更"));
        }
        let old_id = state.status.session_id.unwrap_or_default();
        let id = U64(old_id
            .0
            .checked_add(1)
            .ok_or_else(|| error(Code::Io, "会话号已用尽"))?);
        state.status = SerialStatus {
            session_id: Some(id),
            latest_seq: state.status.latest_seq,
            config: Some(config.clone()),
            phase: Phase::Opening,
            ..SerialStatus::default()
        };
        state.last_repeat_id = None;
        state.fault_on_close = false;
        state.sys(self.clock.at_ms(), SysEvent::Opening, None);
        let snapshot = state.snapshot();
        drop(state);
        let manager = Arc::clone(self);
        let spawn = thread::Builder::new()
            .name("serial-session".into())
            .spawn(move || manager.run_session(id, config));
        if let Err(error) = spawn {
            let name = snapshot
                .config
                .as_ref()
                .map(|config| config.port.port_name.as_str());
            self.finish_session(id, Some(native::io_error(&error, Stage::Open, name)));
        }
        Ok(snapshot)
    }

    fn close(&self, id: U64) -> Result<SerialStatus, SerialError> {
        let mut state = self.state.lock();
        state.require_session(id, Stage::Close)?;
        state.begin_close(self.clock.at_ms(), None);
        self.changed.notify_all();
        Ok(state.snapshot())
    }

    fn send(&self, request: SendRequest) -> Result<oneshot::Receiver<WriteResult>, SerialError> {
        let SendRequest { session_id, data } = request;
        let stage = Stage::Write;
        let config = self.state.lock().require_slot(session_id, stage)?.clone();
        let data = payload(data, stage, &config)?;
        let mut state = self.state.lock();
        state.require_slot(session_id, stage)?;
        let (done, reply) = oneshot::channel();
        state.slot = Some(Slot::Pending(Manual { data, done }));
        self.changed.notify_all();
        Ok(reply)
    }

    fn start_repeat(&self, request: StartRepeatRequest) -> Result<SerialStatus, SerialError> {
        let StartRepeatRequest {
            session_id,
            data,
            interval_ms,
        } = request;
        let stage = Stage::Repeat;
        let config = self.state.lock().require_slot(session_id, stage)?.clone();
        if !(50..=3_600_000).contains(&interval_ms) {
            return Err(SerialError::new(
                Code::InvalidArgument,
                stage,
                Some(&config.port.port_name),
                "定时间隔必须为 50–3600000 毫秒",
            ));
        }
        let data = payload(data, stage, &config)?;
        let mut state = self.state.lock();
        state.require_slot(session_id, stage)?;
        let repeat_id = U64(state
            .latest_repeat_id
            .0
            .checked_add(1)
            .ok_or_else(|| state.error(Code::Io, stage, "任务号已用尽"))?);
        let info = RepeatInfo {
            repeat_id,
            state: RepeatState::Running,
            interval_ms,
            byte_length: data.len() as u32,
        };
        state.latest_repeat_id = repeat_id;
        state.last_repeat_id = Some(repeat_id);
        state.repeat = Some(RepeatTask {
            info,
            data: data.into(),
            due: self.clock.now() + Duration::from_millis(interval_ms.into()),
            done: watch::channel(None).0,
        });
        state.sys(self.clock.at_ms(), SysEvent::RepeatStarted, None);
        self.changed.notify_all();
        Ok(state.snapshot())
    }

    fn stop_repeat(&self, request: StopRepeatRequest) -> Result<StopReply, SerialError> {
        let StopRepeatRequest {
            session_id,
            repeat_id,
        } = request;
        let mut state = self.state.lock();
        state.require_session(session_id, Stage::Repeat)?;
        repeat_id.require_id(Stage::Repeat, "任务号")?;
        if state.last_repeat_id != Some(repeat_id) {
            return Err(state.error(Code::Stale, Stage::Repeat, "定时任务已变更"));
        }
        state.stop_repeat(self.clock.at_ms());
        self.changed.notify_all();
        Ok(match &state.repeat {
            Some(task) => StopReply::Waiting(task.done.subscribe()),
            None => StopReply::Ready(Box::new(state.snapshot())),
        })
    }

    fn status(&self) -> SerialStatus {
        self.state.lock().snapshot()
    }

    fn view(&self, after_seq: U64) -> Result<SerialView, SerialError> {
        let page = {
            let state = self.state.lock();
            state.records.page(&state.snapshot(), after_seq)?
        };
        Ok(page.into())
    }

    pub(crate) fn request_exit(&self) -> ExitAction {
        let mut state = self.state.lock();
        match state.exit {
            ExitGate::Running if state.status.phase.is_active() => {
                let deadline = self.clock.now() + Duration::from_secs(2);
                state.exit = ExitGate::Waiting;
                state.begin_close(self.clock.at_ms(), None);
                self.changed.notify_all();
                ExitAction::WaitUntil(deadline)
            }
            ExitGate::Running | ExitGate::Released => {
                state.exit = ExitGate::Exiting;
                ExitAction::Proceed
            }
            ExitGate::Waiting | ExitGate::Exiting => ExitAction::Prevent,
        }
    }

    pub(crate) fn wait_for_exit(&self, deadline: Duration) {
        let mut state = self.state.lock();
        while state.status.phase.is_active() {
            let remaining = deadline.saturating_sub(self.clock.now());
            if remaining.is_zero() {
                break;
            }
            self.changed.wait_for(&mut state, remaining);
        }
        state.exit = ExitGate::Released;
    }
}

#[tauri::command]
pub(crate) async fn serial_list_ports(
    state: tauri::State<'_, Arc<SerialManager>>,
) -> Result<Vec<PortInfo>, SerialError> {
    let manager = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || manager.list_ports())
        .await
        .map_err(|error| SerialError::new(Code::Io, Stage::List, None, error.to_string()))?
}

#[tauri::command]
pub(crate) async fn serial_open(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<SerialStatus, SerialError> {
    if !request
        .get("config")
        .and_then(|config| config.get("port"))
        .is_some_and(Value::is_object)
    {
        return Err(SerialError::new(
            Code::InvalidArgument,
            Stage::Open,
            None,
            "线路配置和端口必须为对象",
        ));
    }
    state.inner().open(decode(request, Stage::Open)?)
}

#[tauri::command]
pub(crate) async fn serial_close(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<SerialStatus, SerialError> {
    let request: CloseRequest = decode(request, Stage::Close)?;
    state.close(request.session_id)
}

#[tauri::command]
pub(crate) async fn serial_send(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<WriteReceipt, SerialError> {
    state
        .send(decode(request, Stage::Write)?)?
        .await
        .map_err(|error| SerialError::new(Code::Io, Stage::Write, None, error.to_string()))?
}

#[tauri::command]
pub(crate) async fn serial_start_repeat(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<SerialStatus, SerialError> {
    state.start_repeat(decode(request, Stage::Repeat)?)
}

#[tauri::command]
pub(crate) async fn serial_stop_repeat(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<SerialStatus, SerialError> {
    match state.stop_repeat(decode(request, Stage::Repeat)?)? {
        StopReply::Ready(snapshot) => Ok(*snapshot),
        StopReply::Waiting(mut reply) => {
            let result = reply.wait_for(Option::is_some).await.map_err(|error| {
                SerialError::new(Code::Io, Stage::Repeat, None, error.to_string())
            })?;
            Ok(result.as_ref().expect("定时停止通知包含快照").clone())
        }
    }
}

#[tauri::command]
pub(crate) async fn serial_status(
    state: tauri::State<'_, Arc<SerialManager>>,
) -> Result<SerialStatus, SerialError> {
    Ok(state.status())
}

#[tauri::command]
pub(crate) async fn serial_view(
    state: tauri::State<'_, Arc<SerialManager>>,
    request: Value,
) -> Result<SerialView, SerialError> {
    let request: ViewRequest = decode(request, Stage::View)?;
    state.view(request.after_seq)
}
