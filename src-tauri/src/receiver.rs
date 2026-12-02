//! 独立的 UDP 监听任务。累计计数覆盖整轮监听，只有明细使用固定容量。
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    io::ErrorKind,
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub mod framing;
pub mod history;
mod tcp;
use framing::Framing;
type Log = Arc<Mutex<Option<Recording>>>;
const SOURCES: usize = 256;
mod preview;
mod recording;
#[cfg(test)]
mod throughput_probe;
use recording::Recording;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    packets: u64,
    bytes: u64,
    last_at: u64,
    mbps: f64,
    #[serde(skip)]
    previous_bytes: u64,
}

impl Counts {
    fn update_rate(&mut self, elapsed: f64) {
        self.mbps = (self.bytes - self.previous_bytes) as f64 * 8.0 / elapsed / 1_000_000.0;
        self.previous_bytes = self.bytes;
    }
}

#[derive(Clone, Serialize)]
struct Packet {
    id: u64,
    at: u64,
    source: SocketAddr,
    length: usize,
    #[serde(skip)]
    payload: Arc<[u8]>,
    overflow: bool,
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    running: bool,
    framing: Option<Framing>,
    connections: usize,
    peer: Option<SocketAddr>,
    decode_errors: u64,
    address: Option<SocketAddr>,
    group: Option<Ipv4Addr>,
    interface: Option<Ipv4Addr>,
    error: Option<String>,
    packets: u64,
    bytes: u64,
    mbps: f64,
    pps: f64,
    sources: BTreeMap<SocketAddr, Counts>,
    other: Counts,
    preview_enabled: bool,
    preview_skipped: u64,
    log_path: Option<String>,
    recording: bool,
    logged: u64,
    log_error: Option<String>,
    session: u64,
}

impl Snapshot {
    fn source_counts(&mut self, source: SocketAddr) -> &mut Counts {
        if self.sources.len() < SOURCES || self.sources.contains_key(&source) {
            self.sources.entry(source).or_default()
        } else {
            &mut self.other
        }
    }
    fn received(&mut self, source: SocketAddr, n: usize) {
        self.bytes += n as u64;
        let stats = self.source_counts(source);
        stats.bytes += n as u64;
        stats.last_at = now_ms();
    }
    fn record(&mut self, source: SocketAddr, payload: &[u8], logging: bool) -> Option<Packet> {
        let at = now_ms();
        self.packets += 1;

        let overflow = self.sources.len() >= SOURCES && !self.sources.contains_key(&source);
        let stats = self.source_counts(source);
        stats.packets += 1;

        stats.last_at = at;
        if !self.preview_enabled && !logging {
            return None;
        }
        let packet = Packet {
            id: self.packets,
            overflow,
            source,
            at,
            length: payload.len(),
            payload: Arc::from(payload),
        };
        Some(packet)
    }
}

#[derive(Default)]
pub struct Receiver {
    rates: crate::rates::Shared,
    data: Arc<Mutex<Snapshot>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    log: Arc<Mutex<Option<Recording>>>,
    history: history::Shared,
}

impl Receiver {
    pub(crate) fn activity(&self) -> Option<&'static str> {
        let data = self.data.lock();
        data.running.then_some(if data.peer.is_some() { "接收中" } else { "监听中" })
    }

    fn start(
        &mut self,
        ip: IpAddr,
        port: u16,
        group: Option<Ipv4Addr>,
        preview: bool,
        log_path: Option<String>,
        framing: Option<Framing>,
        stream: Option<TcpStream>,
    ) -> Result<(), String> {
        if self.data.lock().running {
            return Err("正在监听，请先停止当前任务".into());
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        if group.is_some_and(|addr| !addr.is_multicast() || !ip.is_ipv4()) {
            return Err("请使用 IPv4 监听地址和有效的 IPv4 组播地址".into());
        }
        let bind_ip = if group.is_some() {
            IpAddr::V4(Ipv4Addr::UNSPECIFIED)
        } else {
            ip
        };
        let mut peer = None;
        let mut clients = Vec::new();
        let (input, address) = if let Some(config) = &framing {
            let rule = config.compile()?;
            if let Some(s) = stream {
                let local = s.local_addr().map_err(|e| e.to_string())?;
                let remote = s.peer_addr().map_err(|e| e.to_string())?;
                peer = Some(remote);
                clients.push(tcp::Client::new(s, remote).map_err(|e| e.to_string())?);
                (Input::Tcp(None, rule), local)
            } else {
                let listener =
                    TcpListener::bind((ip, port)).map_err(|e| crate::net::bind_message("TCP", (ip, port).into(), &e))?;
                listener.set_nonblocking(true).map_err(|e| e.to_string())?;
                let local = listener.local_addr().map_err(|e| e.to_string())?;
                (Input::Tcp(Some(listener), rule), local)
            }
        } else {
            let socket = UdpSocket::bind((bind_ip, port))
                .map_err(|e| crate::net::bind_message("UDP", (bind_ip, port).into(), &e))?;
            // 增加突发流量的缓冲空间，系统可按本机上限调整。
            let _ = socket2::SockRef::from(&socket).set_recv_buffer_size(4 * 1024 * 1024);
            if let (Some(addr), IpAddr::V4(interface)) = (group, ip) {
                socket
                    .join_multicast_v4(&addr, &interface)
                    .map_err(|e| format!("加入组播 {addr} 失败：{e}"))?;
            }
            socket
                .set_read_timeout(Some(Duration::from_millis(100)))
                .map_err(|e| e.to_string())?;
            let local = socket.local_addr().map_err(|e| e.to_string())?;
            (Input::Udp(socket), local)
        };
        let data = Arc::new(Mutex::new(Snapshot {
            running: true,
            address: Some(address),
            peer,
            connections: clients.len(),
            framing,
            group,
            interface: match (group, ip) {
                (Some(_), IpAddr::V4(addr)) => Some(addr),
                _ => None,
            },
            preview_enabled: preview,
            session: self.data.lock().session + 1,
            ..Default::default()
        }));
        let shared = Arc::clone(&data);
        let history = history::Shared::default();
        let preview_sink = preview::Preview::open(history.clone(), data.clone())?;
        let writer = Some(Recording::open(log_path, data.clone(), preview_sink)?);
        let log = Arc::new(Mutex::new(writer));
        let active_log = Arc::clone(&log);
        self.stop.store(false, Ordering::Release);
        let stop = Arc::clone(&self.stop);
        let rates = crate::rates::Shared::default();
        let sampler = crate::rates::Sampler::new(rates.clone());
        self.worker = Some(
            thread::Builder::new()
                .name("network-receiver".into())
                .spawn(move || receive(input, shared, stop, active_log, clients, sampler))
                .map_err(|e| e.to_string())?,
        );
        self.data = data;
        self.rates = rates;
        self.log = log;
        self.history = history;
        Ok(())
    }
    pub(crate) fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.stop();
    }
}

enum Input {
    Udp(UdpSocket),
    Tcp(Option<TcpListener>, framing::Rule),
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// 高包速时短暂等待数据报入队，再连续读到 WouldBlock，以减少逐包唤醒。
// 稀疏流量仍阻塞等待首包。
#[cfg(any(windows, target_os = "macos"))]
struct UdpBurst {
    window: Instant,
    packets: usize,
    draining: bool,
}

#[cfg(any(windows, target_os = "macos"))]
impl UdpBurst {
    fn received(&mut self, socket: &UdpSocket) -> std::io::Result<()> {
        if self.draining {
            return Ok(());
        }
        self.packets += 1;
        if self.packets == 64 {
            if self.window.elapsed() <= Duration::from_millis(2) {
                socket.set_nonblocking(true)?;
                self.draining = true;
                thread::sleep(Duration::from_micros(500));
            }
            self.packets = 0;
            self.window = Instant::now();
        }
        Ok(())
    }

    fn empty(&mut self, socket: &UdpSocket) -> std::io::Result<()> {
        if self.draining {
            socket.set_nonblocking(false)?;
            self.draining = false;
        }
        self.packets = 0;
        self.window = Instant::now();
        Ok(())
    }
}
fn receive(
    input: Input,
    data: Arc<Mutex<Snapshot>>,
    stop: Arc<AtomicBool>,
    log: Arc<Mutex<Option<Recording>>>,
    mut clients: Vec<tcp::Client>,
    mut sampler: crate::rates::Sampler,
) {
    let mut buffer = [0; 65536];
    #[cfg(any(windows, target_os = "macos"))]
    let mut burst = UdpBurst {
        window: Instant::now(),
        packets: 0,
        draining: false,
    };
    let (mut start, mut packets, mut bytes) = (Instant::now(), 0, 0);
    while !stop.load(Ordering::Acquire) {
        match &input {
            Input::Tcp(listener, rule) => {
                if let Err(e) = tcp::poll(listener.as_ref(), rule, &mut clients, &data, &log) {
                    data.lock().error = Some(e.to_string());
                    break;
                }
                if listener.is_none() && clients.is_empty() {
                    break;
                }
            }
            Input::Udp(socket) => match socket.recv_from(&mut buffer) {
                Ok((n, source)) => {
                    publish(&data, &log, source, &buffer[..n]);
                    #[cfg(any(windows, target_os = "macos"))]
                    if let Err(e) = burst.received(socket) {
                        data.lock().error = Some(format!("切换接收模式失败：{e}"));
                        break;
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted
                    ) =>
                {
                    #[cfg(any(windows, target_os = "macos"))]
                    if e.kind() != ErrorKind::Interrupted {
                        if let Err(e) = burst.empty(socket) {
                            data.lock().error = Some(format!("恢复阻塞接收失败：{e}"));
                            break;
                        }
                    }
                }
                Err(e) => {
                    data.lock().error = Some(format!("接收失败：{e}"));
                    break;
                }
            },
        }
        let elapsed = start.elapsed().as_secs_f64();
        if elapsed >= 1.0 {
            let mut s = data.lock();
            sampler.sample(s.bytes, s.packets, false);
            s.mbps = (s.bytes - bytes) as f64 * 8.0 / elapsed / 1_000_000.0;
            s.pps = (s.packets - packets) as f64 / elapsed;
            for source in s.sources.values_mut() {
                source.update_rate(elapsed);
            }
            s.other.update_rate(elapsed);
            (start, packets, bytes) = (Instant::now(), s.packets, s.bytes);
        }
    }
    {
        let s = data.lock();
        sampler.sample(s.bytes, s.packets, true);
    }
    let mut log = log.lock();
    log.take();
    let mut s = data.lock();
    s.connections = 0;
    s.running = false;
    s.mbps = 0.0;
    s.pps = 0.0;
    s.other.mbps = 0.0;
    for source in s.sources.values_mut() {
        source.mbps = 0.0;
    }
}

fn publish(data: &Mutex<Snapshot>, log: &Log, source: SocketAddr, payload: &[u8]) {
    let mut log = log.lock();
    let mut stats = data.lock();
    if stats.framing.is_none() {
        stats.received(source, payload.len());
    }
    let preview = stats.preview_enabled;
    let recording = stats.recording;
    let packet = stats.record(source, payload, recording);
    drop(stats);
    if let (Some(writer), Some(packet)) = (log.as_ref(), packet) {
        if !writer.send(packet, preview) {
            log.take();
        }
    }
}

#[tauri::command]
pub async fn start_receiver(
    state: tauri::State<'_, Mutex<Receiver>>,
    ip: IpAddr,
    port: u16,
    group: Option<Ipv4Addr>,
    preview: Option<bool>,
    log_path: Option<String>,
    framing: Option<Framing>,
    peer: Option<IpAddr>,
) -> Result<(), String> {
    if framing.is_some() && group.is_some() {
        return Err("TCP 不支持组播".into());
    }
    if port == 0 {
        return Err("端口须为 1 至 65535".into());
    }
    let stream = if let Some(remote) = peer {
        framing
            .as_ref()
            .ok_or("客户端需要 TCP 拆帧配置")?
            .compile()?;
        if state.lock().data.lock().running {
            return Err("接收任务正在运行".into());
        }
        Some(
            tauri::async_runtime::spawn_blocking(move || -> std::io::Result<TcpStream> {
                let addr = SocketAddr::new(remote, port);
                let socket = socket2::Socket::new(
                    socket2::Domain::for_address(addr),
                    socket2::Type::STREAM,
                    Some(socket2::Protocol::TCP),
                )?;
                socket.bind(&SocketAddr::new(ip, 0).into())?;
                socket.connect_timeout(&addr.into(), Duration::from_secs(5))?;
                Ok(socket.into())
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("连接 {remote}:{port} 失败：{e}"))?,
        )
    } else {
        None
    };
    state.lock().start(
        ip,
        port,
        group,
        preview.unwrap_or(false),
        log_path,
        framing,
        stream,
    )
}

#[tauri::command]
pub fn stop_receiver(state: tauri::State<'_, Mutex<Receiver>>) {
    state.lock().stop();
}

#[tauri::command]
pub fn receiver_rates(state: tauri::State<'_, Mutex<Receiver>>) -> crate::rates::History {
    state.lock().rates.lock().clone()
}

#[tauri::command]
pub fn receiver_status(state: tauri::State<'_, Mutex<Receiver>>) -> Snapshot {
    state.lock().data.lock().clone()
}
fn history_view(
    state: &tauri::State<'_, Mutex<Receiver>>,
    session: u64,
) -> Result<history::View, String> {
    let r = state.lock();
    if r.data.lock().session != session {
        return Err("监听会话已更换".into());
    }
    let view = r.history.lock().view();
    Ok(view)
}
#[tauri::command]
pub async fn receiver_packet(
    state: tauri::State<'_, Mutex<Receiver>>,
    session: u64,
    id: u64,
) -> Result<Vec<u8>, String> {
    let view = history_view(&state, session)?;
    tauri::async_runtime::spawn_blocking(move || view.packet(id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn receiver_history_page(
    state: tauri::State<'_, Mutex<Receiver>>,
    session: u64,
    source: Option<String>,
    start: i64,
    count: usize,
    byte_start: usize,
    byte_count: usize,
) -> Result<history::Page, String> {
    let view = history_view(&state, session)?;
    tauri::async_runtime::spawn_blocking(move || {
        view.page(
            source.as_deref(),
            start,
            count.clamp(1, 200),
            byte_start.min(framing::MAX_FRAME),
            byte_count.min(2048),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn receiver_history_find(
    state: tauri::State<'_, Mutex<Receiver>>,
    session: u64,
    source: Option<String>,
    packet_id: Option<u64>,
    hex: Option<String>,
    from_id: Option<u64>,
    direction: String,
) -> Result<Option<history::Hit>, String> {
    let view = history_view(&state, session)?;
    let prev = direction == "prev";
    let text = hex.unwrap_or_default();
    if packet_id.is_none()
        && (text.is_empty() || text.len() % 2 != 0 || !text.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("请输入成对的十六进制字节".into());
    }
    let needle = text
        .as_bytes()
        .chunks_exact(2)
        .map(|b| u8::from_str_radix(std::str::from_utf8(b).unwrap(), 16).unwrap())
        .collect::<Vec<_>>();
    tauri::async_runtime::spawn_blocking(move || {
        view.find(
            source.as_deref(),
            packet_id,
            &needle,
            from_id.unwrap_or(if prev { i64::MAX as u64 } else { 0 }),
            prev,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn receiver_preview(state: tauri::State<'_, Mutex<Receiver>>, enabled: bool) {
    state.lock().data.lock().preview_enabled = enabled;
}
#[tauri::command]
pub fn receiver_recording(
    state: tauri::State<'_, Mutex<Receiver>>,
    path: Option<String>,
) -> Result<(), String> {
    let r = state.lock();
    let mut log = r.log.lock();
    if !r.data.lock().running {
        return Err("监听已停止".into());
    }
    let preview = log.as_ref().ok_or("接收写入线程已停止")?.preview.clone();
    if let Some(path) = path {
        if r.data.lock().recording {
            return Err("正在录制".into());
        }
        let writer = Recording::open(Some(path), r.data.clone(), preview)?;
        log.take();
        *log = Some(writer);
        r.data.lock().recording = true;
    } else {
        log.take();
        *log = Some(Recording::open(None, r.data.clone(), preview)?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn large_datagram_sender() -> UdpSocket {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        // macOS 的默认 UDP 发送缓冲可能小于测试用的 60 000 字节数据报。
        socket2::SockRef::from(&socket)
            .set_send_buffer_size(128 * 1024)
            .unwrap();
        socket
    }
    #[test]
    fn stalled_preview_does_not_hold_up_reception_or_formal_recording() {
        let mut r = Receiver::default();
        let path = std::env::temp_dir().join(format!(
            "preview-pressure-{}-{}.log",
            std::process::id(),
            now_ms()
        ));
        r.start(
            Ipv4Addr::LOCALHOST.into(),
            0,
            None,
            true,
            Some(path.to_string_lossy().into()),
            None,
            None,
        )
        .unwrap();
        let history = r.history.lock();
        let target = r.data.lock().address.unwrap();
        let tx = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        for _ in 0..40 {
            for _ in 0..250 {
                tx.send_to(&[1; 40], target).unwrap();
            }
            thread::sleep(Duration::from_millis(2));
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        while r.data.lock().logged < 10000 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let counts = r.data.lock().clone();
        drop(history);
        r.stop();
        assert_eq!((counts.packets, counts.logged), (10000, 10000));
        let skipped = r.data.lock().preview_skipped;
        assert!(skipped > 0);
        assert_eq!(
            r.history
                .lock()
                .view()
                .page(None, -1, 1, 0, 1)
                .unwrap()
                .total as u64
                + skipped,
            10000
        );
        std::fs::remove_file(path).unwrap();
    }
    /// 64 字节载荷，目标 80 Mbps；发送期间交替读取最新页、历史页，并查找 HEX。
    #[test]
    #[ignore = "本机 UDP 小包持续吞吐测试"]
    fn preview_64byte_loopback() {
        const COUNT: u64 = 1_562_500;
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        for preview in [false, true] {
            let mut r = Receiver::default();
            r.start(ip, 0, None, preview, None, None, None).unwrap();
            let target = r.data.lock().address.unwrap();
            let history = r.history.clone();
            let done = Arc::new(AtomicBool::new(false));
            let finished = done.clone();
            let reader = preview.then(|| {
                thread::spawn(move || {
                    let mut age = Vec::new();
                    while !finished.load(Ordering::Acquire) {
                        thread::sleep(Duration::from_millis(250));
                        let view = history.lock().view();
                        let latest = view.page(None, -1, 32, 0, 64).unwrap();
                        if let Some(last) = latest.rows.last() {
                            age.push(now_ms().saturating_sub(last.at));
                            view.page(None, (latest.total / 2) as i64, 32, 0, 64)
                                .unwrap();
                            view.find(None, None, &[0xcc, 0xdd], last.id, true).unwrap();
                        }
                    }
                    age.sort_unstable();
                    eprintln!(
                        "refreshes={} latest_age_ms_p50={} p95={}",
                        age.len(),
                        age[age.len() / 2],
                        age[age.len() * 95 / 100]
                    );
                })
            });
            let start = Instant::now();
            thread::scope(|scope| {
                for lane in 0..4 {
                    scope.spawn(move || {
                        let tx = UdpSocket::bind((ip, 0)).unwrap();
                        let mut packet = [7; 64];
                        for i in (lane..COUNT).step_by(4) {
                            if i / 4 % 32 == 0 {
                                while start.elapsed().as_nanos() < u128::from(i) * 6400 {
                                    std::hint::spin_loop();
                                }
                            }
                            packet[..2].copy_from_slice(if i % 256 == 0 {
                                &[0xcc, 0xdd]
                            } else {
                                &[7, 7]
                            });
                            tx.send_to(&packet, target).unwrap();
                        }
                    });
                }
            });
            let elapsed = start.elapsed().as_secs_f64();
            done.store(true, Ordering::Release);
            if let Some(reader) = reader {
                reader.join().unwrap();
            }
            let deadline = Instant::now() + Duration::from_secs(2);
            while r.data.lock().packets < COUNT && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(10));
            }
            r.stop();
            let s = r.data.lock();
            let history = r.history.lock().view().page(None, -1, 1, 0, 1).unwrap();
            eprintln!("preview={preview} seconds={elapsed:.3} tx={COUNT} tx_mbps={:.3} rx={} bytes={} preview_skipped={} retained={} error={:?}", COUNT as f64*512.0/elapsed/1e6, s.packets,s.bytes,s.preview_skipped,history.total,s.error);
            assert_eq!(s.bytes, s.packets * 64);
        }
    }
    /// 10 MB/s 载荷，包长 400 字节，每毫秒发 25 包。
    #[test]
    #[ignore = "本机 UDP 吞吐对照测试"]
    fn preview_80mbps_loopback() {
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        for preview in [false, true] {
            let mut r = Receiver::default();
            r.start(ip, 0, None, preview, None, None, None).unwrap();
            let addr = r.data.lock().address.unwrap();
            let tx = UdpSocket::bind((ip, 0)).unwrap();
            let history = r.history.clone();
            let reader = preview.then(|| {
                thread::spawn(move || {
                    for _ in 0..8 {
                        thread::sleep(Duration::from_millis(250));
                        let view = history.lock().view();
                        view.page(None, -1, 32, 0, 64).unwrap();
                    }
                })
            });
            let start = Instant::now();
            for tick in 0..2000 {
                while start.elapsed() < Duration::from_millis(tick) {
                    std::hint::spin_loop();
                }
                for _ in 0..25 {
                    tx.send_to(&[7; 400], addr).unwrap();
                }
            }
            let elapsed = start.elapsed();
            if let Some(reader) = reader {
                reader.join().unwrap();
            }
            let deadline = Instant::now() + Duration::from_secs(2);
            while r.data.lock().packets < 50000 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            r.stop();
            let s = r.data.lock();
            let visible = r.history.lock().view().page(None, -1, 1, 0, 1).unwrap();
            eprintln!(
                "preview={preview} tx=50000 tx_mbps={:.2} rx={} history={}",
                160.0 / elapsed.as_secs_f64(),
                s.packets,
                visible.total
            );
            assert_eq!(s.packets, 50000);
            assert_eq!(visible.total, if preview { 50000 } else { 0 });
        }
    }
    #[test]
    fn tcp_connections_decode_independently_and_recover_after_truncated_peer() {
        use std::{
            io::Write,
            net::{Shutdown, TcpStream},
        };
        let mut receiver = Receiver::default();
        let framing = Framing::Length {
            offset: 0,
            width: 1,
            little: false,
            payload: false,
            adjustment: 0,
        };
        receiver
            .start(
                Ipv4Addr::LOCALHOST.into(),
                0,
                None,
                true,
                None,
                Some(framing),
                None,
            )
            .unwrap();
        let addr = receiver.data.lock().address.unwrap();
        let mut a = TcpStream::connect(addr).unwrap();
        let mut b = TcpStream::connect(addr).unwrap();
        a.write_all(&[3, 0xaa]).unwrap();
        b.write_all(&[2, 0xcc, 2, 0xdd, 3]).unwrap();
        b.shutdown(Shutdown::Write).unwrap();
        a.write_all(&[0xbb]).unwrap();
        a.shutdown(Shutdown::Write).unwrap();
        let mut invalid = TcpStream::connect(addr).unwrap();
        invalid.write_all(&[0]).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            let s = receiver.data.lock();
            if s.decode_errors == 2 && s.packets == 3 {
                break;
            }
            drop(s);
            thread::sleep(Duration::from_millis(3));
        }
        receiver.stop();
        let s = receiver.data.lock();
        assert_eq!((s.packets, s.bytes, s.decode_errors), (3, 9, 2));
        assert_eq!(s.sources[&a.local_addr().unwrap()].packets, 1);
        assert_eq!(s.sources[&b.local_addr().unwrap()].packets, 2);
        drop(s);
        let view = receiver.history.lock().view();
        let frames = (1..=3)
            .map(|id| view.packet(id).unwrap())
            .collect::<Vec<_>>();
        for frame in [vec![3, 0xaa, 0xbb], vec![2, 0xcc], vec![2, 0xdd]] {
            assert!(frames.contains(&frame))
        }
    }
    #[test]
    fn full_log_appends_and_flushes_even_without_preview() {
        let path = std::env::temp_dir().join(format!(
            "udp-log-{}-{}.log",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, "previous\n").unwrap();
        let mut r = Receiver::default();
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        r.start(
            ip,
            0,
            None,
            false,
            Some(path.to_str().unwrap().into()),
            None,
            None,
        )
        .unwrap();
        let target = r.data.lock().address.unwrap();
        let a = large_datagram_sender();
        let b = UdpSocket::bind((ip, 0)).unwrap();
        let payload = vec![0xa5; 60_000];
        a.send_to(&payload, target).unwrap();
        b.send_to(&[], target).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while r.data.lock().packets < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        r.stop();
        let s = r.data.lock();
        assert_eq!((s.logged, s.bytes, s.sources.len()), (2, 60_000, 2));
        assert!(!s.recording);
        let contents = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<_> = contents.lines().collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "previous");
        assert!(lines.iter().any(|l| l.ends_with(&format!(
            "\t{}\t60000\t{}",
            a.local_addr().unwrap(),
            "A5".repeat(60_000)
        ))));
        assert!(lines
            .iter()
            .any(|l| l.ends_with(&format!("\t{}\t0\t", b.local_addr().unwrap()))));
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn udp_preview_switch_preserves_packet_ids_and_payloads_after_a_burst() {
        let mut r = Receiver::default();
        let ip = Ipv4Addr::LOCALHOST;
        r.start(ip.into(), 0, None, false, None, None, None)
            .unwrap();
        let address = r.data.lock().address.unwrap();
        let tx = large_datagram_sender();
        let wait_for = |r: &Receiver, expected| {
            let end = Instant::now() + Duration::from_secs(3);
            while r.data.lock().packets < expected && Instant::now() < end {
                thread::sleep(Duration::from_millis(1));
            }
            assert_eq!(r.data.lock().packets, expected);
        };
        for n in 0..256u16 {
            tx.send_to(&n.to_be_bytes(), address).unwrap();
        }
        wait_for(&r, 256);
        r.data.lock().preview_enabled = true;
        thread::sleep(Duration::from_millis(150));
        let large = vec![0xA5; 60_000];
        for bytes in [&[][..], &[0x11, 0x22], large.as_slice()] {
            tx.send_to(bytes, address).unwrap();
        }
        wait_for(&r, 259);
        r.data.lock().preview_enabled = false;
        tx.send_to(&[0x33], address).unwrap();
        wait_for(&r, 260);
        r.stop();
        let s = r.data.lock();
        assert!(!s.running);
        assert_eq!(s.bytes, 256 * 2 + 2 + 60_000 + 1);
        assert_eq!(s.sources[&tx.local_addr().unwrap()].packets, 260);
        let view = r.history.lock().view();
        assert_eq!(view.page(None, -1, 1, 0, 10).unwrap().total, 3);
        assert_eq!(view.packet(257).unwrap(), Vec::<u8>::new());
        assert_eq!(view.packet(258).unwrap(), [0x11, 0x22]);
        assert_eq!(view.packet(259).unwrap(), large);
    }

    #[test]
    fn loopback_counts_empty_and_large_datagrams_and_retains_stopped_result() {
        let mut receiver = Receiver::default();
        let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        receiver.start(ip, 0, None, true, None, None, None).unwrap();
        let address = receiver.data.lock().address.unwrap();
        let tx = UdpSocket::bind((ip, 0)).unwrap();
        for payload in [&[][..], &[7; 4096][..]] {
            tx.send_to(payload, address).unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while receiver.data.lock().packets != 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        receiver.stop();
        let s = receiver.data.lock();
        assert_eq!((s.packets, s.bytes), (2, 4096));
        assert_eq!(s.sources[&tx.local_addr().unwrap()].packets, 2);
        assert_eq!(
            receiver.history.lock().view().packet(2).unwrap().len(),
            4096
        );
        assert!(!s.running);
        drop(s);
        assert!(receiver
            .start(
                ip,
                tx.local_addr().unwrap().port(),
                None,
                false,
                None,
                None,
                None
            )
            .is_err());
        assert_eq!(receiver.data.lock().packets, 2);
        receiver
            .start(ip, address.port(), None, false, None, None, None)
            .unwrap();
        assert_eq!(receiver.data.lock().packets, 0);
    }
}
