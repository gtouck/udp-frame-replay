use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst},
        mpsc,
    },
};

use serde_json::json;

use super::{native::Handles, *};

mod platform;

const WAIT: Duration = Duration::from_secs(3);

fn eventually<T>(mut read: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(value) = read() {
            return value;
        }
        assert!(Instant::now() < deadline, "等待后台状态超时");
        thread::sleep(Duration::from_millis(1));
    }
}

fn until_phase(manager: &SerialManager, phase: Phase) -> SerialStatus {
    eventually(|| {
        let status = manager.status();
        (status.phase == phase).then_some(status)
    })
}

fn finish_send(mut result: oneshot::Receiver<WriteResult>) -> WriteResult {
    eventually(|| match result.try_recv() {
        Ok(result) => Some(result),
        Err(oneshot::error::TryRecvError::Empty) => None,
        Err(error) => panic!("{error}"),
    })
}

#[derive(Default)]
struct TestClock(AtomicU64);

impl Clock for TestClock {
    fn now(&self) -> Duration {
        Duration::from_millis(self.0.load(SeqCst))
    }

    fn at_ms(&self) -> i64 {
        1_800_000_000_000 + self.0.load(SeqCst) as i64
    }
}

#[derive(Default)]
struct Gate {
    entered: AtomicUsize,
    released: Mutex<bool>,
    wake: Condvar,
}

impl Gate {
    fn block(&self) {
        let mut released = self.released.lock();
        self.entered.fetch_add(1, SeqCst);
        while !*released {
            assert!(
                !self.wake.wait_for(&mut released, WAIT * 2).timed_out(),
                "模拟驱动未释放"
            );
        }
    }

    fn wait_for_entry(&self) {
        eventually(|| (self.entered.load(SeqCst) != 0).then_some(()));
    }

    fn release(&self) {
        *self.released.lock() = true;
        self.wake.notify_all();
    }
}

fn port(name: &str, serial_number: Option<&str>) -> PortInfo {
    PortInfo {
        port: PortRef {
            port_name: name.into(),
            vid: Some(0x1234),
            pid: Some(0xabcd),
            serial_number: serial_number.map(str::to_owned),
        },
        kind: PortKind::Usb,
        manufacturer: Some("厂商".into()),
        product: Some("产品".into()),
    }
}

fn config(port: PortRef) -> SerialConfig {
    SerialConfig {
        port,
        baud_rate: 115_200,
        data_bits: 8,
        stop_bits: 1,
        parity: Parity::None,
        flow_control: FlowControl::None,
    }
}

fn send(
    manager: &SerialManager,
    id: U64,
    data: Value,
) -> Result<oneshot::Receiver<WriteResult>, SerialError> {
    manager.send(SendRequest {
        session_id: id,
        data,
    })
}

fn repeat(manager: &SerialManager, id: U64, interval_ms: u32) -> Result<SerialStatus, SerialError> {
    manager.start_repeat(StartRepeatRequest {
        session_id: id,
        data: json!([0xff]),
        interval_ms,
    })
}

fn stop(manager: &SerialManager, id: U64, repeat_id: U64) -> Result<StopReply, SerialError> {
    manager.stop_repeat(StopRepeatRequest {
        session_id: id,
        repeat_id,
    })
}

fn receipt(result: Result<oneshot::Receiver<WriteResult>, SerialError>) -> WriteResult {
    finish_send(result?)
}

fn view(manager: &SerialManager, after: u64) -> Value {
    serde_json::to_value(manager.view(U64(after)).expect("游标有效")).unwrap()
}

fn events(view: &Value) -> Vec<&str> {
    view["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|record| record["event"].as_str())
        .collect()
}

fn tx_hex(view: &Value) -> Vec<&str> {
    view["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|record| record["direction"] == "TX")
        .map(|record| record["hex"].as_str().unwrap())
        .collect()
}

type OpenStep = Box<dyn FnOnce(&SerialConfig) -> Result<Handles, SerialError> + Send>;
type ReadStep = Box<dyn FnOnce(&mut [u8]) -> io::Result<usize> + Send>;
type WriteStep = Box<dyn FnOnce(&[u8]) -> io::Result<usize> + Send>;

struct MockReader {
    pending: mpsc::Receiver<ReadStep>,
    _handle: MockHandle,
}

impl Read for MockReader {
    fn read(&mut self, data: &mut [u8]) -> io::Result<usize> {
        assert_eq!(data.len(), MAX_PAYLOAD);
        match self.pending.recv_timeout(Duration::from_millis(5)) {
            Ok(step) => step(data),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(io::ErrorKind::TimedOut.into()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }
}

#[derive(Default)]
struct WriteScript {
    calls: Mutex<Vec<Vec<u8>>>,
    steps: Mutex<VecDeque<WriteStep>>,
    stall: AtomicUsize,
}

struct MockWriter {
    script: Arc<WriteScript>,
    _handle: MockHandle,
}

impl Write for MockWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        assert!(data.len() <= 256);
        let step = self.script.steps.lock().pop_front();
        self.script.calls.lock().push(data.to_vec());
        match step {
            Some(step) => step(data),
            None if self.script.stall.load(SeqCst) != 0 => Ok(0),
            None => Ok(data.len()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        panic!("串口发送不调用 flush");
    }
}

struct MockHandle(Arc<AtomicUsize>);

impl MockHandle {
    fn new(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, SeqCst);
        Self(Arc::clone(counter))
    }
}

impl Drop for MockHandle {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

#[derive(Default)]
struct Mock {
    ports: Mutex<Vec<PortInfo>>,
    list_failure: Mutex<Option<SerialError>>,
    list_gate: Mutex<Option<Arc<Gate>>>,
    lists: AtomicUsize,
    opens: AtomicUsize,
    handles: Arc<AtomicUsize>,
    open_steps: Mutex<VecDeque<OpenStep>>,
}

impl Backend for Arc<Mock> {
    fn list(&self) -> Result<Vec<PortInfo>, SerialError> {
        self.lists.fetch_add(1, SeqCst);
        let gate = self.list_gate.lock().take();
        if let Some(gate) = gate {
            gate.block();
        }
        match self.list_failure.lock().clone() {
            Some(error) => Err(error),
            None => Ok(self.ports.lock().clone()),
        }
    }

    fn open(&self, config: &SerialConfig) -> Result<Handles, SerialError> {
        self.opens.fetch_add(1, SeqCst);
        let step = self
            .open_steps
            .lock()
            .pop_front()
            .expect("模拟打开需要预设作业");
        step(config)
    }
}

struct Harness {
    manager: Arc<SerialManager>,
    clock: Arc<TestClock>,
    mock: Arc<Mock>,
    config: SerialConfig,
}

impl Harness {
    fn new() -> Self {
        let fixture = port("COM12", Some("first"));
        let mock = Arc::new(Mock::default());
        *mock.ports.lock() = vec![fixture.clone()];
        Self::with_mock(mock, config(fixture.port))
    }

    fn with_mock(mock: Arc<Mock>, config: SerialConfig) -> Self {
        let clock = Arc::new(TestClock::default());
        let manager = Arc::new(SerialManager::new(
            Box::new(Arc::clone(&mock)),
            clock.clone(),
        ));
        Self {
            manager,
            clock,
            mock,
            config,
        }
    }

    fn advance(&self, ms: u64) {
        let _state = self.manager.state.lock();
        self.clock.0.fetch_add(ms, SeqCst);
        self.manager.changed.notify_all();
    }

    fn open(&self, expected_session_id: Option<U64>) -> Result<SerialStatus, SerialError> {
        self.manager.open(OpenRequest {
            expected_session_id,
            config: self.config.clone(),
        })
    }

    fn opened(&self) -> U64 {
        let snapshot = self.open(self.manager.status().session_id).unwrap();
        assert_eq!(snapshot.phase, Phase::Opening);
        assert_eq!(snapshot.config, Some(self.config.clone()));
        let id = snapshot.session_id.unwrap();
        assert_eq!(until_phase(&self.manager, Phase::Open).session_id, Some(id));
        id
    }

    fn close(&self, id: U64) {
        assert_eq!(self.manager.close(id).unwrap().phase, Phase::Closing);
        until_phase(&self.manager, Phase::Closed);
        assert_eq!(self.mock.handles.load(SeqCst), 0);
    }

    fn mock_io(&self, open_gate: Option<Arc<Gate>>, write_error_may_transfer: bool) -> MockIo {
        let script = Arc::new(WriteScript::default());
        let (read, pending) = mpsc::channel();
        let handles = Arc::clone(&self.mock.handles);
        let writer = Arc::clone(&script);
        self.mock.open_steps.lock().push_back(Box::new(move |_| {
            let reader = MockReader {
                pending,
                _handle: MockHandle::new(&handles),
            };
            if let Some(gate) = open_gate {
                gate.block();
            }
            let writer = MockWriter {
                script: writer,
                _handle: MockHandle::new(&handles),
            };
            Ok(Handles {
                reader: Box::new(reader),
                writer: Box::new(writer),
                write_error_may_transfer,
            })
        }));
        MockIo { read, script }
    }
}

struct MockIo {
    read: mpsc::Sender<ReadStep>,
    script: Arc<WriteScript>,
}

impl MockIo {
    fn write_step(&self, step: impl FnOnce(&[u8]) -> io::Result<usize> + Send + 'static) {
        self.script.steps.lock().push_back(Box::new(step));
    }

    fn stall(&self, enabled: bool) {
        self.script.stall.store(usize::from(enabled), SeqCst);
    }

    fn calls(&self) -> Vec<Vec<u8>> {
        self.script.calls.lock().clone()
    }

    fn wait_for_calls(&self, count: usize) {
        eventually(|| (self.script.calls.lock().len() >= count).then_some(()));
    }

    fn read_step(&self, step: impl FnOnce(&mut [u8]) -> io::Result<usize> + Send + 'static) {
        self.read.send(Box::new(step)).expect("模拟读取线程存活");
    }

    fn rx(&self, bytes: Vec<u8>) {
        self.read_step(move |data| {
            data[..bytes.len()].copy_from_slice(&bytes);
            Ok(bytes.len())
        });
    }
}

#[test]
fn metadata_only_discovery_identity_and_retry() {
    let h = Harness::new();
    let m = &h.manager;
    h.mock.ports.lock().clear();
    assert!(m.list_ports().unwrap().is_empty());
    *h.mock.ports.lock() = vec![
        port("COM12", Some("first")),
        port("COM2", None),
        port("COM12", Some("first")),
    ];
    assert_eq!(
        m.list_ports()
            .unwrap()
            .iter()
            .map(|p| p.port.port_name.as_str())
            .collect::<Vec<_>>(),
        ["COM2", "COM12"]
    );
    assert_eq!(h.mock.opens.load(SeqCst), 0);

    for (ports, expected_code) in [
        (vec![port("COM12", Some("other"))], Code::Stale),
        (vec![port("COM12", None)], Code::Stale),
        (vec![], Code::Unavailable),
    ] {
        *h.mock.ports.lock() = ports;
        let opening = h.open(m.status().session_id).unwrap();
        assert_eq!(opening.phase, Phase::Opening);
        let failed = until_phase(m, Phase::Faulted);
        assert_eq!(failed.session_id, opening.session_id);
        assert_eq!(failed.last_error.unwrap().code, expected_code);
        assert_eq!(h.mock.opens.load(SeqCst), 0);
    }

    *h.mock.list_failure.lock() = Some(SerialError::new(Code::Io, Stage::List, None, "枚举失败"));
    let status = m.status();
    assert_eq!(m.list_ports().unwrap_err().stage, Stage::List);
    assert_eq!(m.status(), status);
    *h.mock.list_failure.lock() = None;
    *h.mock.ports.lock() = vec![port("COM12", Some("first"))];
    let _io = h.mock_io(None, false);
    let id = h.opened();
    h.close(id);
    assert_eq!(id, U64(4));
}

#[test]
fn listing_and_open_recheck_are_serialized() {
    let h = Harness::new();
    let gate = Arc::new(Gate::default());
    *h.mock.list_gate.lock() = Some(Arc::clone(&gate));
    let m = h.manager.clone();
    let listing = thread::spawn(move || m.list_ports());
    gate.wait_for_entry();
    let _io = h.mock_io(None, false);
    let id = h.open(None).unwrap().session_id.unwrap();
    assert_eq!(h.mock.lists.load(SeqCst), 1);
    assert_eq!(h.mock.opens.load(SeqCst), 0);
    gate.release();
    assert_eq!(listing.join().unwrap().unwrap().len(), 1);
    until_phase(&h.manager, Phase::Open);
    assert_eq!(h.mock.lists.load(SeqCst), 2);
    h.close(id);
}

#[test]
fn late_open_releases_before_terminal_state_and_stale_requests_are_isolated() {
    let h = Harness::new();
    let m = &h.manager;
    let gate = Arc::new(Gate::default());
    let _io = h.mock_io(Some(Arc::clone(&gate)), false);
    let first = h.open(None).unwrap().session_id.unwrap();
    gate.wait_for_entry();
    assert_eq!(m.close(first).unwrap().phase, Phase::Closing);
    assert_eq!(m.close(first).unwrap().phase, Phase::Closing);
    assert_eq!(h.open(Some(first)).unwrap_err().code, Code::Busy);
    assert_eq!(h.mock.handles.load(SeqCst), 1);
    gate.release();
    until_phase(m, Phase::Closed);
    assert_eq!(h.mock.handles.load(SeqCst), 0);
    assert_eq!(events(&view(m, 0)), ["opening", "closing", "closed"]);

    let _io = h.mock_io(None, false);
    let second = h.opened();
    let scheduled = repeat(m, second, 50).unwrap().repeat.unwrap();
    assert_eq!(m.close(first).unwrap_err().code, Code::Stale);
    assert_eq!(send(m, first, json!([65])).unwrap_err().code, Code::Stale);
    assert_eq!(
        stop(m, first, scheduled.repeat_id).err().unwrap().code,
        Code::Stale
    );
    assert_eq!(m.status().repeat, Some(scheduled));
    h.close(second);
}

#[test]
fn open_errors_release_and_accept_retry_with_failed_id() {
    let h = Harness::new();
    for (code, reason) in [
        (Code::Unavailable, "占用"),
        (Code::UnsupportedConfig, "驱动拒绝"),
        (Code::Io, "克隆失败"),
    ] {
        let handles = Arc::clone(&h.mock.handles);
        h.mock.open_steps.lock().push_back(Box::new(move |config| {
            let _acquired = MockHandle::new(&handles);
            Err(SerialError::new(
                code,
                Stage::Open,
                Some(&config.port.port_name),
                reason,
            ))
        }));
        let opening = h.open(h.manager.status().session_id).unwrap();
        let failed = until_phase(&h.manager, Phase::Faulted);
        assert_eq!(failed.session_id, opening.session_id);
        assert_eq!(failed.last_error.unwrap().code, code);
        assert_eq!(h.mock.handles.load(SeqCst), 0);
    }
    let _io = h.mock_io(None, false);
    h.close(h.opened());
}

#[test]
fn writes_use_confirmed_prefix_and_one_record_per_logical_send() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, false);
    let id = h.opened();
    io.write_step(|_| Ok(2));
    io.write_step(|_| Err(io::ErrorKind::Interrupted.into()));
    let result = send(m, id, json!([0xe4, 0xb8, 0xad, 65, 13, 10])).unwrap();
    io.wait_for_calls(2);
    h.advance(20);
    // 如果时钟推进发生在模拟中断返回前，下一次唤醒仍按原偏移重试。
    eventually(|| {
        h.advance(10);
        (io.calls().len() == 3).then_some(())
    });
    assert_eq!(finish_send(result).unwrap().written, 6);
    assert_eq!(
        io.calls(),
        [
            vec![0xe4, 0xb8, 0xad, 65, 13, 10],
            vec![0xad, 65, 13, 10],
            vec![0xad, 65, 13, 10]
        ]
    );
    assert_eq!(tx_hex(&view(m, 0)), ["E4B8AD410D0A"]);
    assert_eq!((m.status().tx_bytes, m.status().tx_count), (U64(6), U64(1)));

    let large = json!(vec![255; MAX_PAYLOAD]);
    assert_eq!(receipt(send(m, id, large)).unwrap().written, 4096);
    assert_eq!(io.calls().len(), 3 + 16);
    assert_eq!(
        send(m, id, json!(vec![0; MAX_PAYLOAD + 1]))
            .unwrap_err()
            .code,
        Code::InvalidArgument
    );
    assert_eq!(
        send(m, id, json!([256])).unwrap_err().code,
        Code::InvalidArgument
    );
    assert_eq!(
        send(m, id, json!([])).unwrap_err().code,
        Code::InvalidArgument
    );
    h.close(id);
}

#[test]
fn baud_and_width_validation_happens_before_io() {
    let mut h = Harness::new();
    h.config.baud_rate = 0;
    assert_eq!(h.open(None).unwrap_err().code, Code::InvalidArgument);
    h.config.baud_rate = u32::MAX;
    h.config.data_bits = 5;
    h.config.stop_bits = 2;
    assert_eq!(h.open(None).unwrap_err().code, Code::UnsupportedConfig);
    h.config.data_bits = 7;
    let io = h.mock_io(None, false);
    let id = h.opened();
    assert_eq!(
        send(&h.manager, id, json!([128])).unwrap_err().code,
        Code::InvalidArgument
    );
    assert!(io.calls().is_empty());
    assert_eq!(
        receipt(send(&h.manager, id, json!([127]))).unwrap().written,
        1
    );
    h.close(id);
    h.config.baud_rate = 1;
    h.config.parity = Parity::Even;
    assert_eq!(worker::progress_limit(&h.config), Duration::from_secs(22));
}

#[test]
fn zero_progress_is_recoverable_and_stops_repeat() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, false);
    let id = h.opened();
    let repeat = repeat(m, id, 3_600_000).unwrap().repeat.unwrap();
    io.write_step(|_| Ok(2));
    io.stall(true);
    let pending = send(m, id, json!([65, 66, 67, 68, 69])).unwrap();
    io.wait_for_calls(2);
    h.advance(1_000);
    let failed = finish_send(pending).unwrap_err();
    assert_eq!(
        (failed.code, failed.written, failed.transfer_unknown),
        (Code::WriteTimeout, Some(2), false)
    );
    assert_eq!(m.status().phase, Phase::Open);
    assert_eq!(m.status().last_error, Some(failed));
    assert!(m.status().repeat.is_none());
    assert!(matches!(
        stop(m, id, repeat.repeat_id),
        Ok(StopReply::Ready(_))
    ));
    let snapshot = view(m, 0);
    assert_eq!(tx_hex(&snapshot), ["4142"]);
    assert!(events(&snapshot).contains(&"writeFailed"));

    let stalled = send(m, id, json!([65])).unwrap();
    io.wait_for_calls(3);
    h.advance(1_000);
    assert_eq!(finish_send(stalled).unwrap_err().written, Some(0));
    assert_eq!(m.status().tx_count, U64(1));
    io.stall(false);
    receipt(send(m, id, json!([0, 255]))).unwrap();
    assert!(m.status().last_error.is_none());
    h.close(id);
}

#[test]
fn unknown_native_timeout_faults_with_only_confirmed_bytes() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, true);
    let id = h.opened();
    io.write_step(|_| Ok(2));
    io.write_step(|_| Err(io::ErrorKind::TimedOut.into()));
    let err = receipt(send(m, id, json!([65, 66, 67, 68, 69]))).unwrap_err();
    assert_eq!(
        (err.code, err.written, err.transfer_unknown),
        (Code::Io, Some(2), true)
    );
    assert_eq!(until_phase(m, Phase::Faulted).last_error, Some(err));
    assert_eq!(h.mock.handles.load(SeqCst), 0);
    let snapshot = view(m, 0);
    assert_eq!(tx_hex(&snapshot), ["4142"]);
    assert_eq!(
        events(&snapshot),
        ["opening", "opened", "closing", "faulted"]
    );
    assert_eq!(send(m, id, json!([65])).unwrap_err().code, Code::NotOpen);
}

#[test]
fn reading_accounts_bytes_and_only_driver_errors_trigger_disconnect() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, false);
    let id = h.opened();
    io.read_step(|_| Ok(0));
    io.read_step(|_| Err(io::ErrorKind::WouldBlock.into()));
    io.read_step(|_| Err(io::ErrorKind::Interrupted.into()));
    io.rx(vec![0xe4]);
    eventually(|| {
        h.advance(50);
        (m.status().rx_count == U64(1)).then_some(())
    });
    receipt(send(m, id, json!([0, 255]))).unwrap();
    io.rx(vec![0xb8, 0xad]);
    eventually(|| (m.status().rx_count == U64(2)).then_some(()));
    assert_eq!(m.status().phase, Phase::Open);
    assert_eq!(m.status().rx_bytes, U64(3));
    assert_eq!(view(m, 0)["records"][2]["hex"], "E4");
    assert_eq!(view(m, 0)["records"][4]["hex"], "B8AD");
    io.read_step(|_| Err(io::ErrorKind::BrokenPipe.into()));
    let status = until_phase(m, Phase::Faulted);
    let err = status.last_error.unwrap();
    assert_eq!(
        (err.code, err.stage, err.written),
        (Code::Disconnected, Stage::Read, None)
    );
    assert_eq!(h.mock.handles.load(SeqCst), 0);
}

#[test]
fn close_accounts_inflight_positive_returns_and_waits_for_both_handles() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, true);
    let id = h.opened();
    let reader = Arc::new(Gate::default());
    let writer = Arc::new(Gate::default());
    let reading = reader.clone();
    io.read_step(move |data| {
        reading.block();
        data[0] = 9;
        Ok(1)
    });
    let writing = writer.clone();
    io.write_step(move |_| {
        writing.block();
        Ok(1)
    });
    let pending = send(m, id, json!([65, 66])).unwrap();
    reader.wait_for_entry();
    writer.wait_for_entry();
    assert_eq!(m.close(id).unwrap().phase, Phase::Closing);
    assert_eq!(h.open(Some(id)).unwrap_err().code, Code::Busy);
    writer.release();
    let err = finish_send(pending).unwrap_err();
    assert_eq!(
        (err.code, err.written, err.transfer_unknown),
        (Code::Canceled, Some(1), false)
    );
    assert_eq!(m.status().phase, Phase::Closing);
    assert_eq!(h.mock.handles.load(SeqCst), 2);
    reader.release();
    let terminal = until_phase(m, Phase::Closed);
    assert_eq!(terminal.rx_count, U64(1));
    assert_eq!(terminal.tx_count, U64(1));
    assert_eq!(terminal.last_error, None);
    assert_eq!(h.mock.handles.load(SeqCst), 0);
    assert_eq!(io.calls(), [vec![65, 66]]);
}

#[test]
fn first_fault_wins_and_full_inflight_write_is_still_successful() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, true);
    let id = h.opened();
    let writer = Arc::new(Gate::default());
    let gate = writer.clone();
    io.write_step(move |data| {
        gate.block();
        Ok(data.len())
    });
    let pending = send(m, id, json!([65, 66])).unwrap();
    writer.wait_for_entry();
    io.read_step(|_| Err(io::ErrorKind::BrokenPipe.into()));
    let closing = until_phase(m, Phase::Closing);
    assert_eq!(
        closing.last_error.as_ref().unwrap().code,
        Code::Disconnected
    );
    assert_eq!(m.close(id).unwrap(), closing);
    writer.release();
    assert_eq!(finish_send(pending).unwrap().written, 2);
    assert_eq!(
        until_phase(m, Phase::Faulted).last_error,
        closing.last_error
    );
}

#[test]
fn repeat_schedule_skips_elapsed_periods_and_reserves_one_write_slot() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, false);
    let id = h.opened();
    assert_eq!(repeat(m, id, 49).unwrap_err().code, Code::InvalidArgument);
    assert_eq!(
        repeat(m, id, 3_600_001).unwrap_err().code,
        Code::InvalidArgument
    );
    let task = repeat(m, id, 50).unwrap().repeat.unwrap();
    assert_eq!(repeat(m, id, 50).unwrap_err().code, Code::Busy);
    let writer = Arc::new(Gate::default());
    let gate = writer.clone();
    io.write_step(move |data| {
        gate.block();
        Ok(data.len())
    });
    h.advance(49);
    assert!(io.calls().is_empty());
    h.advance(501);
    writer.wait_for_entry();
    assert_eq!(io.calls().len(), 1);
    assert_eq!(send(m, id, json!([65])).unwrap_err().code, Code::Busy);
    h.advance(300);
    writer.release();
    eventually(|| (m.status().tx_count == U64(1)).then_some(()));
    h.advance(49);
    assert_eq!(io.calls().len(), 1);
    h.advance(1);
    eventually(|| (m.status().tx_count == U64(2)).then_some(()));

    let writer = Arc::new(Gate::default());
    let gate = writer.clone();
    io.write_step(move |data| {
        gate.block();
        Ok(data.len())
    });
    let manual = send(m, id, json!([65])).unwrap();
    writer.wait_for_entry();
    h.advance(100);
    writer.release();
    assert!(finish_send(manual).is_ok());
    h.advance(49);
    assert_eq!(io.calls().len(), 3);
    h.advance(1);
    eventually(|| (m.status().tx_count == U64(4)).then_some(()));
    assert!(matches!(
        stop(m, id, task.repeat_id),
        Ok(StopReply::Ready(_))
    ));
    h.close(id);
}

#[test]
fn overlapping_stop_calls_share_completion_and_cannot_cancel_new_repeat() {
    let h = Harness::new();
    let m = &h.manager;
    let io = h.mock_io(None, false);
    let id = h.opened();
    let writer = Arc::new(Gate::default());
    let gate = writer.clone();
    io.write_step(move |_| {
        gate.block();
        Ok(1)
    });
    let first = m
        .start_repeat(StartRepeatRequest {
            session_id: id,
            data: json!([65, 66]),
            interval_ms: 50,
        })
        .unwrap()
        .repeat
        .unwrap()
        .repeat_id;
    h.advance(50);
    writer.wait_for_entry();
    let StopReply::Waiting(mut a) = stop(m, id, first).ok().unwrap() else {
        panic!("定时原生调用仍在途")
    };
    let StopReply::Waiting(mut b) = stop(m, id, first).ok().unwrap() else {
        panic!("第二次停止应共享通知")
    };
    assert_eq!(m.status().repeat.unwrap().state, RepeatState::Stopping);
    assert!(a.borrow().is_none() && b.borrow().is_none());
    writer.release();
    let done = eventually(|| a.borrow_and_update().clone());
    assert_eq!(b.borrow_and_update().as_ref(), Some(&done));
    assert!(done.repeat.is_none());
    assert_eq!(done.tx_bytes, U64(1));
    h.advance(100);
    assert_eq!(io.calls().len(), 1);
    assert!(matches!(stop(m, id, first), Ok(StopReply::Ready(_))));
    let second = repeat(m, id, 3_600_000).unwrap().repeat.unwrap().repeat_id;
    assert_eq!(stop(m, id, first).err().unwrap().code, Code::Stale);
    assert_eq!(m.status().repeat.unwrap().repeat_id, second);

    let writer = Arc::new(Gate::default());
    let gate = writer.clone();
    io.write_step(move |data| {
        gate.block();
        Ok(data.len())
    });
    let manual = send(m, id, json!([67])).unwrap();
    writer.wait_for_entry();
    assert!(matches!(stop(m, id, second), Ok(StopReply::Ready(_))));
    writer.release();
    assert_eq!(finish_send(manual).unwrap().written, 1);
    h.close(id);
}

#[test]
fn exit_grace_closes_the_gate_and_releases_the_exit_request_once() {
    let h = Harness::new();
    let m = &h.manager;
    let writer = Arc::new(Gate::default());
    let io = h.mock_io(None, false);
    let id = h.opened();
    let gate = writer.clone();
    io.write_step(move |_| {
        gate.block();
        Ok(0)
    });
    let manual = send(m, id, json!([65])).unwrap();
    writer.wait_for_entry();
    let ExitAction::WaitUntil(deadline) = m.request_exit() else {
        panic!("仍有驱动调用在途")
    };
    assert_eq!(m.request_exit(), ExitAction::Prevent);
    assert_eq!(m.status().phase, Phase::Closing);
    assert_eq!(h.open(Some(id)).unwrap_err().code, Code::Busy);
    let (done, result) = mpsc::channel();
    let manager = m.clone();
    let waiter = thread::spawn(move || {
        manager.wait_for_exit(deadline);
        done.send(()).unwrap();
    });
    h.advance(1999);
    assert!(result.try_recv().is_err());
    h.advance(1);
    result.recv_timeout(WAIT).unwrap();
    waiter.join().unwrap();
    assert_eq!(m.request_exit(), ExitAction::Proceed);
    assert_eq!(m.request_exit(), ExitAction::Prevent);
    assert_eq!(m.status().phase, Phase::Closing);
    writer.release();
    assert_eq!(finish_send(manual).unwrap_err().code, Code::Canceled);
    until_phase(m, Phase::Closed);
    assert_eq!(h.mock.handles.load(SeqCst), 0);
}

fn seed(manager: &SerialManager, latest_seq: u64) {
    let mut state = manager.state.lock();
    state.status.session_id = Some(U64(1));
    state.status.config = Some(config(port("COM2", None).port));
    state.status.latest_seq = U64(latest_seq);
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedContract {
    initial_status: Value,
    invalid_argument: Value,
    valid_cursors: Vec<Value>,
    invalid_cursors: Vec<Value>,
    invalid_send: Value,
    limits: Limits,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    max_records: usize,
    max_bytes: usize,
    page_records: usize,
    page_bytes: usize,
}

fn shared_contract() -> SharedContract {
    serde_json::from_str(include_str!("../../../testdata/serial-debug-contract.json"))
        .expect("共享串口合同样本有效")
}

#[test]
fn record_limits_use_whole_records_and_keep_cumulative_counters() {
    let limits = shared_contract().limits;
    for (count, length, page_size) in [
        (limits.max_records + 1, 1, limits.page_records),
        (
            limits.max_bytes / MAX_PAYLOAD + 1,
            MAX_PAYLOAD,
            limits.page_bytes / MAX_PAYLOAD,
        ),
    ] {
        let manager = SerialManager::default();
        seed(&manager, 0);
        let bytes = vec![0xaa; length];
        for _ in 0..count {
            manager.state.lock().push(10, Entry::Rx(&bytes));
        }
        let first = view(&manager, 0);
        assert_eq!(first["firstSeq"], "2");
        assert_eq!(first["gap"], "1");
        assert_eq!(first["status"]["rxCount"], count.to_string());
        assert_eq!(first["status"]["rxBytes"], (count * length).to_string());
        let records = first["records"].as_array().unwrap();
        assert_eq!(records.len(), page_size);
        assert_eq!(records[0]["hex"], "AA".repeat(length));
        assert_eq!(records[0]["origin"], Value::Null);
        assert_eq!(records[0]["note"], Value::Null);
        assert_eq!(records[0]["event"], Value::Null);
        assert_eq!(first["hasMore"], true);
        let next = first["nextAfter"].as_str().unwrap().parse::<u64>().unwrap();
        let second = view(&manager, next);
        assert_eq!(second["records"][0]["seq"], (next + 1).to_string());
        assert_eq!(second["gap"], "0");
        assert_eq!(view(&manager, count as u64)["hasMore"], false);
        assert_eq!(
            manager.view(U64(count as u64 + 1)).err().unwrap().code,
            Code::InvalidArgument
        );
    }
}

#[test]
fn exact_page_boundaries_cover_gaps_and_u64_max() {
    let limits = shared_contract().limits;
    let page_end = (limits.page_bytes / MAX_PAYLOAD) as u64;
    let m = SerialManager::default();
    let empty = view(&m, 0);
    assert_eq!(empty["firstSeq"], "0");
    assert_eq!(empty["records"], json!([]));
    assert_eq!(empty["hasMore"], false);
    seed(&m, 0);
    let data = [0xcc; MAX_PAYLOAD];
    for _ in 0..=page_end {
        m.state.lock().push(1, Entry::Rx(&data));
    }
    let first = view(&m, 0);
    assert_eq!(first["nextAfter"], page_end.to_string());
    assert_eq!(first["hasMore"], true);
    let last = view(&m, page_end);
    assert_eq!(last["records"].as_array().unwrap().len(), 1);
    assert_eq!(last["nextAfter"], (page_end + 1).to_string());
    assert_eq!(last["hasMore"], false);
    for _ in 0..=limits.max_bytes / MAX_PAYLOAD {
        m.state.lock().push(2, Entry::Rx(&data));
    }
    let overwritten = view(&m, page_end);
    assert_eq!(overwritten["gap"], "2");
    assert_eq!(overwritten["records"][0]["seq"], (page_end + 3).to_string());

    let m = SerialManager::default();
    let after = u64::MAX - limits.page_records as u64;
    seed(&m, after);
    let note = "串".repeat(100);
    for _ in 0..limits.page_records {
        m.state.lock().sys(3, SysEvent::Closing, Some(&note));
    }
    let page = view(&m, after);
    assert_eq!(
        page["records"].as_array().unwrap().len(),
        limits.page_records
    );
    assert_eq!(page["records"][0]["direction"], "SYS");
    assert_eq!(page["records"][0]["byteLength"], 0);
    assert_eq!(page["records"][0]["hex"], "");
    assert_eq!(page["records"][0]["note"].as_str().unwrap().len(), 255);
    assert_eq!(page["nextAfter"], u64::MAX.to_string());
    assert_eq!(page["hasMore"], false);
    let end = view(&m, u64::MAX);
    assert_eq!(end["records"], json!([]));
    assert_eq!(end["nextAfter"], u64::MAX.to_string());
}

#[test]
fn ipc_data_types_and_nullable_fields_follow_contract() {
    let mut fixture = shared_contract();
    let m = SerialManager::default();
    if cfg!(not(windows)) {
        fixture.initial_status["platform"] = json!(std::env::consts::OS);
    }
    assert_eq!(
        serde_json::to_value(m.status()).unwrap(),
        fixture.initial_status
    );
    for cursor in fixture.valid_cursors {
        let request: ViewRequest = decode(json!({"afterSeq": cursor}), Stage::View).unwrap();
        assert_eq!(serde_json::to_value(request.after_seq).unwrap(), cursor);
    }
    fixture.invalid_cursors.push(json!("１"));
    for cursor in fixture.invalid_cursors {
        let error = decode::<ViewRequest>(json!({"afterSeq": cursor}), Stage::View)
            .err()
            .unwrap();
        assert!(!error.message.is_empty());
        // 合同固定字段与错误码，具体消息随无效游标的原因变化。
        fixture.invalid_argument["message"] = json!(error.message);
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            fixture.invalid_argument
        );
    }
    assert_eq!(m.close(U64(0)).unwrap_err().code, Code::InvalidArgument);

    let h = Harness::new();
    let io = h.mock_io(None, false);
    let id = h.opened();
    let request = decode(fixture.invalid_send["request"].clone(), Stage::Write).unwrap();
    let before = h.manager.status();
    let invalid_send = h.manager.send(request).unwrap_err();
    assert_eq!(
        (invalid_send.code, invalid_send.stage),
        (Code::InvalidArgument, Stage::Write)
    );
    assert_eq!(h.manager.status(), before);
    assert!(io.calls().is_empty());
    h.close(id);
}
