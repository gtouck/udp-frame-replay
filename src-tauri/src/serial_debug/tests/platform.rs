use super::*;

fn request_open(manager: &Arc<SerialManager>, config: SerialConfig) -> U64 {
    manager
        .open(OpenRequest {
            expected_session_id: manager.status().session_id,
            config,
        })
        .unwrap()
        .session_id
        .unwrap()
}

fn open_native(manager: &Arc<SerialManager>, config: SerialConfig) -> U64 {
    let id = request_open(manager, config);
    let status = eventually(|| {
        let status = manager.status();
        matches!(status.phase, Phase::Open | Phase::Faulted).then_some(status)
    });
    assert_eq!(status.phase, Phase::Open, "{:?}", status.last_error);
    id
}

fn roundtrip(manager: &Arc<SerialManager>, config: SerialConfig, peer: &mut (impl Read + Write)) {
    let id = open_native(manager, config);
    let test_bytes = [0, 255, 0x11, 0x13, 0x0d, 0x0a];
    assert_eq!(
        receipt(send(manager, id, json!(test_bytes)))
            .unwrap()
            .written,
        test_bytes.len() as u32
    );
    let mut received = [0; 6];
    peer.read_exact(&mut received).unwrap();
    assert_eq!(received, test_bytes);
    peer.write_all(&test_bytes).unwrap();
    eventually(|| (manager.status().rx_bytes == U64(test_bytes.len() as u64)).then_some(()));
    let snapshot = view(manager, 0);
    assert_eq!(tx_hex(&snapshot), ["00FF11130D0A"]);
    let rx: String = snapshot["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|record| record["direction"] == "RX")
        .map(|record| record["hex"].as_str().unwrap())
        .collect();
    assert_eq!(rx, "00FF11130D0A");
    assert_eq!(manager.close(id).unwrap().phase, Phase::Closing);
    until_phase(manager, Phase::Closed);
}

#[test]
fn native_enumeration_returns_unique_system_names() {
    let manager = SerialManager::default();
    let ports = manager.list_ports().unwrap();
    let names: std::collections::HashSet<_> =
        ports.iter().map(|entry| &entry.port.port_name).collect();
    assert_eq!(ports.len(), names.len());
    assert!(names.iter().all(|name| !name.is_empty()));
    assert_eq!(manager.status().phase, Phase::Closed);
    assert_eq!(manager.status().latest_seq, U64(0));
    eprintln!("系统枚举：{names:?}");
}

#[cfg(windows)]
fn windows_test_config(manager: &SerialManager, variable: &str) -> SerialConfig {
    let name = std::env::var(variable).expect("请指定可用于测试的 COM 端口");
    let port = manager
        .list_ports()
        .unwrap()
        .into_iter()
        .find(|entry| entry.port.port_name == name)
        .expect("测试端口必须已由 Windows 枚举");
    config(port.port)
}

#[cfg(windows)]
#[test]
#[ignore = "需要 SERIAL_DEBUG_TEST_PORT 指定可独占的 Windows 串口，只测试打开和释放"]
fn windows_native_exclusive_lifecycle() {
    let first = Arc::new(SerialManager::default());
    let second = Arc::new(SerialManager::default());
    let config = windows_test_config(&first, "SERIAL_DEBUG_TEST_PORT");
    let id = open_native(&first, config.clone());
    request_open(&second, config.clone());
    let error = until_phase(&second, Phase::Faulted).last_error.unwrap();
    assert_eq!((error.stage, error.code), (Stage::Open, Code::Unavailable));
    assert!(!error.message.is_empty());
    eprintln!("Windows 独占拒绝：{}", error.message);
    assert_eq!(first.close(id).unwrap().phase, Phase::Closing);
    until_phase(&first, Phase::Closed);
    let next = open_native(&second, config);
    assert_eq!(second.close(next).unwrap().phase, Phase::Closing);
    until_phase(&second, Phase::Closed);
}

#[cfg(windows)]
#[test]
#[ignore = "需要 SERIAL_DEBUG_TEST_PORT 和 SERIAL_DEBUG_TEST_PEER 指定系统可枚举的串口对"]
fn windows_com_pair_roundtrip() {
    let manager = Arc::new(SerialManager::default());
    let config = windows_test_config(&manager, "SERIAL_DEBUG_TEST_PORT");
    let peer_config = windows_test_config(&manager, "SERIAL_DEBUG_TEST_PEER");
    assert_ne!(config.port.port_name, peer_config.port.port_name);
    let mut peer = serialport::new(peer_config.port.port_name, config.baud_rate)
        .timeout(WAIT)
        .open_native()
        .unwrap();
    roundtrip(&manager, config, &mut peer);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn posix_pty_roundtrip() {
    use serialport::SerialPort;

    let (mut peer, slave) = serialport::TTYPort::pair().unwrap();
    peer.set_timeout(WAIT).unwrap();
    let config = config(PortRef {
        port_name: slave.name().unwrap(),
        ..PortRef::default()
    });
    let mock = Arc::new(Mock::default());
    *mock.ports.lock() = vec![PortInfo {
        port: config.port.clone(),
        kind: PortKind::Unknown,
        manufacturer: None,
        product: None,
    }];
    #[cfg(target_os = "linux")]
    {
        drop(slave);
        mock.open_steps
            .lock()
            .push_back(Box::new(|config| Native.open(config)));
    }
    #[cfg(target_os = "macos")]
    {
        let mut slave = slave;
        slave.set_timeout(native::IO_TIMEOUT).unwrap();
        // 普通 macOS PTY 不支持 IOSSIOSPEED，直接交给与真实线路相同的句柄适配器。
        mock.open_steps
            .lock()
            .push_back(Box::new(move |config| native::posix_handles(slave, config)));
    }
    let manager = Arc::new(SerialManager::new(
        Box::new(mock),
        Arc::new(RealClock(Instant::now())),
    ));
    roundtrip(&manager, config, &mut peer);
}
