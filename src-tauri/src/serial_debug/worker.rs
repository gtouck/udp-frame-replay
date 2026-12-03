use std::io::{self, Read, Write};

use super::{
    native::{io_error, Handles, IO_TIMEOUT},
    *,
};

const WRITE_CHUNK: usize = 256;
const WRITE_BACKOFF: Duration = Duration::from_millis(10);

enum Work {
    Manual(Manual),
    Repeat { id: U64, data: Arc<[u8]> },
}

impl Work {
    fn data(&self) -> &[u8] {
        match self {
            Self::Manual(manual) => &manual.data,
            Self::Repeat { data, .. } => data,
        }
    }

    fn origin(&self) -> Origin {
        match self {
            Self::Manual(_) => Origin::Manual,
            Self::Repeat { .. } => Origin::Repeat,
        }
    }

    fn has_permission(&self, state: &State, session_id: U64) -> bool {
        state.status.session_id == Some(session_id)
            && state.status.phase == Phase::Open
            && match self {
                Self::Manual(_) => true,
                Self::Repeat { id, .. } => state.repeat.as_ref().is_some_and(|task| {
                    task.info.repeat_id == *id && task.info.state == RepeatState::Running
                }),
            }
    }
}

enum WriteEnd {
    Complete,
    Canceled,
    NoProgress,
    Driver(io::Error),
}

impl SerialManager {
    pub(super) fn run_session(self: Arc<Self>, id: U64, config: SerialConfig) {
        let Handles {
            mut reader,
            mut writer,
            write_error_may_transfer,
        } = match self.open_handles(id, &config) {
            Ok(Some(handles)) => handles,
            Ok(None) => return self.finish_session(id, None),
            Err(error) => return self.finish_session(id, Some(error)),
        };
        if !self.is_opening(id) {
            drop((reader, writer));
            return self.finish_session(id, None);
        }

        let manager = Arc::clone(&self);
        let progress_limit = progress_limit(&config);
        let writer = thread::Builder::new()
            .name("serial-writer".into())
            .spawn(move || {
                manager.write_loop(
                    id,
                    writer.as_mut(),
                    progress_limit,
                    write_error_may_transfer,
                );
                writer
            });
        let writer = match writer {
            Ok(thread) => thread,
            Err(error) => {
                drop(reader);
                let error = io_error(&error, Stage::Open, Some(&config.port.port_name));
                return self.finish_session(id, Some(error));
            }
        };
        {
            let mut state = self.state.lock();
            if state.status.session_id == Some(id) && state.status.phase == Phase::Opening {
                state.status.phase = Phase::Open;
                state.sys(self.clock.at_ms(), SysEvent::Opened, None);
            }
            self.changed.notify_all();
        }

        self.read_loop(id, reader.as_mut(), &config.port.port_name);
        let writer = writer.join();
        // 两端完成最后一笔记账后再统一释放，终态发布前没有新会话能打开。
        drop((reader, writer));
        self.finish_session(id, None);
    }

    fn is_opening(&self, id: U64) -> bool {
        let state = self.state.lock();
        state.status.session_id == Some(id) && state.status.phase == Phase::Opening
    }

    fn open_handles(&self, id: U64, config: &SerialConfig) -> Result<Option<Handles>, SerialError> {
        let name = &config.port.port_name;
        let ports = {
            let _scan = self.list_gate.lock();
            if !self.is_opening(id) {
                return Ok(None);
            }
            self.scan_ports().map_err(|error| SerialError {
                stage: Stage::Open,
                port_name: Some(name.clone()),
                ..error
            })?
        };
        let selected = ports
            .into_iter()
            .find(|info| info.port.port_name == *name)
            .ok_or_else(|| {
                SerialError::new(
                    Code::Unavailable,
                    Stage::Open,
                    Some(name),
                    "串口已从列表消失",
                )
            })?;
        if !config.port.matches(&selected.port) {
            return Err(SerialError::new(
                Code::Stale,
                Stage::Open,
                Some(name),
                "串口标识已更改，请重新选择",
            ));
        }
        if !self.is_opening(id) {
            return Ok(None);
        }
        self.backend
            .open(&SerialConfig {
                port: selected.port,
                ..config.clone()
            })
            .map(Some)
    }

    pub(super) fn finish_session(&self, id: U64, opening_error: Option<SerialError>) {
        let mut state = self.state.lock();
        if state.status.session_id != Some(id) {
            return;
        }
        let at = self.clock.at_ms();
        match state.status.phase {
            Phase::Opening => {
                if let Some(error) = opening_error {
                    state.fault(at, error);
                }
            }
            Phase::Closing if state.fault_on_close => {
                let error = state
                    .status
                    .last_error
                    .take()
                    .expect("故障关闭需要终止原因");
                state.fault(at, error);
            }
            Phase::Closing => {
                state.status.phase = Phase::Closed;
                state.sys(at, SysEvent::Closed, None);
            }
            _ => {}
        }
        self.changed.notify_all();
    }

    fn read_loop(&self, id: U64, reader: &mut dyn Read, port_name: &str) {
        let mut data = [0; MAX_PAYLOAD];
        loop {
            {
                let state = self.state.lock();
                if state.status.session_id != Some(id) || state.status.phase != Phase::Open {
                    break;
                }
            }
            let result = reader.read(&mut data);
            let at = self.clock.at_ms();
            match result {
                Ok(n) if n != 0 => self.state.lock().push(at, Entry::Rx(&data[..n])),
                Ok(_) => self.read_backoff(id),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => self.read_backoff(id),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => {
                    let mut state = self.state.lock();
                    if state.status.session_id == Some(id) {
                        state.begin_close(at, Some(io_error(&error, Stage::Read, Some(port_name))));
                        self.changed.notify_all();
                    }
                    break;
                }
            }
        }
    }

    fn read_backoff(&self, id: U64) {
        let mut state = self.state.lock();
        let until = self.clock.now() + IO_TIMEOUT;
        while state.status.session_id == Some(id) && state.status.phase == Phase::Open {
            let remaining = until.saturating_sub(self.clock.now());
            if remaining.is_zero() {
                break;
            }
            self.changed.wait_for(&mut state, remaining);
        }
    }

    fn take_work(&self, id: U64) -> Option<Work> {
        let mut state = self.state.lock();
        while state.status.session_id == Some(id) {
            if matches!(state.slot, Some(Slot::Pending(_))) {
                let Some(Slot::Pending(manual)) = state.slot.replace(Slot::Writing(Origin::Manual))
                else {
                    unreachable!("写槽包含已受理的手动请求");
                };
                return Some(Work::Manual(manual));
            }
            match state.status.phase {
                Phase::Opening => self.changed.wait(&mut state),
                Phase::Open => {
                    if let Some(task) = &state.repeat {
                        let remaining = task.due.saturating_sub(self.clock.now());
                        if remaining.is_zero() {
                            let work = Work::Repeat {
                                id: task.info.repeat_id,
                                data: Arc::clone(&task.data),
                            };
                            state.slot = Some(Slot::Writing(Origin::Repeat));
                            return Some(work);
                        }
                        self.changed.wait_for(&mut state, remaining);
                    } else {
                        self.changed.wait(&mut state);
                    }
                }
                _ => break,
            }
        }
        None
    }

    fn write_loop(
        &self,
        id: U64,
        writer: &mut dyn Write,
        progress_limit: Duration,
        error_may_transfer: bool,
    ) {
        while let Some(work) = self.take_work(id) {
            let (written, end) = self.write_work(id, &work, writer, progress_limit);
            self.finish_write(id, work, written, end, error_may_transfer);
        }
    }

    fn write_work(
        &self,
        id: U64,
        work: &Work,
        writer: &mut dyn Write,
        progress_limit: Duration,
    ) -> (usize, WriteEnd) {
        let data = work.data();
        let mut written = 0;
        let mut deadline = self.clock.now() + progress_limit;
        loop {
            let started_at = {
                let state = self.state.lock();
                if !work.has_permission(&state, id) {
                    return (written, WriteEnd::Canceled);
                }
                let now = self.clock.now();
                if now >= deadline {
                    return (written, WriteEnd::NoProgress);
                }
                // 从此处到 write 返回属于同一在途片段。
                now
            };
            let chunk_end = (written + WRITE_CHUNK).min(data.len());
            match writer.write(&data[written..chunk_end]) {
                Ok(n) if n > 0 => {
                    written += n;
                    if written == data.len() {
                        return (written, WriteEnd::Complete);
                    }
                    deadline = self.clock.now() + progress_limit;
                    continue;
                }
                Ok(_) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => return (written, WriteEnd::Driver(error)),
            }
            let until = (started_at + WRITE_BACKOFF).min(deadline);
            let mut state = self.state.lock();
            while work.has_permission(&state, id) {
                let remaining = until.saturating_sub(self.clock.now());
                if remaining.is_zero() {
                    break;
                }
                self.changed.wait_for(&mut state, remaining);
            }
        }
    }

    fn finish_write(
        &self,
        id: U64,
        work: Work,
        written: usize,
        end: WriteEnd,
        error_may_transfer: bool,
    ) {
        let at = self.clock.at_ms();
        let finished_at = self.clock.now();
        let mut state = self.state.lock();
        state.slot = None;
        let origin = work.origin();
        if written != 0 {
            state.push(at, Entry::Tx(origin, &work.data()[..written]));
        }
        let result = match end {
            WriteEnd::Complete => {
                if state.status.phase == Phase::Open {
                    state.status.last_error = None;
                }
                Ok(WriteReceipt {
                    session_id: id,
                    written: written as u32,
                })
            }
            WriteEnd::Driver(error) => {
                let name = state
                    .status
                    .config
                    .as_ref()
                    .map(|config| config.port.port_name.as_str());
                let mut failure = io_error(&error, Stage::Write, name);
                failure.written = Some(written as u32);
                failure.transfer_unknown = error_may_transfer;
                if state.status.phase == Phase::Open {
                    state.begin_close(at, Some(failure.clone()));
                    Err(failure)
                } else {
                    Err(canceled(&state, written, failure.transfer_unknown))
                }
            }
            WriteEnd::NoProgress if work.has_permission(&state, id) => {
                let mut error = state.error(Code::WriteTimeout, Stage::Write, "写入持续无进展");
                error.written = Some(written as u32);
                state.status.last_error = Some(error.clone());
                state.sys(at, SysEvent::WriteFailed, Some(&error.message));
                state.stop_repeat(at);
                Err(error)
            }
            WriteEnd::NoProgress | WriteEnd::Canceled => Err(canceled(&state, written, false)),
        };
        if let Some(task) = state.repeat.as_mut() {
            if task.info.state == RepeatState::Stopping {
                state.end_repeat(at);
            } else if origin == Origin::Repeat || finished_at >= task.due {
                task.due = finished_at + Duration::from_millis(task.info.interval_ms.into());
            }
        }
        self.changed.notify_all();
        if let Work::Manual(manual) = work {
            let _ = manual.done.send(result);
        }
    }
}

fn canceled(state: &State, written: usize, unknown: bool) -> SerialError {
    let mut error = state.error(Code::Canceled, Stage::Write, "写入已取消");
    error.written = Some(written as u32);
    error.transfer_unknown = unknown;
    error
}

pub(super) fn progress_limit(config: &SerialConfig) -> Duration {
    let character_bits = 1
        + u64::from(config.data_bits)
        + u64::from(config.stop_bits)
        + u64::from(config.parity != Parity::None);
    let two_characters = (2_000_000_000 * character_bits).div_ceil(config.baud_rate.into());
    Duration::from_nanos(two_characters).max(Duration::from_secs(1))
}
