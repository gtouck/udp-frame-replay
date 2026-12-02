//! 交互调试的每个会话由一个线程持有套接字；界面按序号增量读取有限的收发记录。
//! 前端命令沿用原参数。debug_open 可传 framing（fixed、sync、length），省略时仅记录原始读取。
//! debug_send 可传 connectionId；定时、逐行及文件分块共用此入口。批量调用应在首步锁定 ID。
//! debug_view 返回 connections（id、peer、local、connected_at）、last、gap、archiving、archive_error。
//! 每行含 local、peer、connection_id；RX 为原始读取，FRAME、PARTIAL、FRAME_ERROR 为解码结果。
//! gap 是当前查询游标至首条可用记录之间已淘汰的条数。会话 generation 变化时从零计算。
//! debug_archive_set 传 path 启用归档，传 null 停止。debug_capture 继续保存旧格式接收日志。
pub(crate) mod archive;
use crate::receiver::framing::{Decoder, Framing, Rule};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize, Serializer};
use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    collections::{BTreeMap, VecDeque},
    io::{self, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream, UdpSocket},
    sync::{
        mpsc::{self, Receiver, Sender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
type Res<T> = Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
// 覆盖基准中每秒 820 条 1400 字节的收发记录，也能容纳合法最大帧。
const MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
const MAX_PREVIEW_LINES: usize = 2048;

fn encode_hex(data: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    let mut hex = String::with_capacity(data.len() * 2);
    for &byte in data {
        hex.push(DIGITS[(byte >> 4) as usize] as char);
        hex.push(DIGITS[(byte & 15) as usize] as char);
    }
    hex
}

fn serialize_hex<S: Serializer>(data: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&encode_hex(data))
}
#[derive(Default)]
struct Capture {
    file: Option<std::fs::File>,
    failure: Option<String>,
}
impl Capture {
    fn change(&mut self, path: Option<String>) -> Res<()> {
        let file = path
            .as_ref()
            .map(|p| {
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(p)
            })
            .transpose()
            .map_err(err)?;
        *self = Self {
            file,
            failure: None,
        };
        Ok(())
    }
    fn append(
        &mut self,
        at: chrono::DateTime<chrono::Local>,
        id: u64,
        peer: SocketAddr,
        data: &[u8],
    ) {
        if let Some(file) = &mut self.file {
            let length = data.len();
            let hex = encode_hex(data);
            if let Err(e) = writeln!(
                file,
                "[{}]\t{id}\t{peer}\t{length}\t{hex}",
                at.format("%Y-%m-%d %H:%M:%S%.3f")
            ) {
                self.file = None;
                self.failure = Some(format!("接收保存已停止：{e}"));
            }
        }
    }
}
#[derive(Deserialize)]
pub struct ReplyRule {
    trigger: Vec<u8>,
    response: Vec<u8>,
}
struct Responder {
    rule: ReplyRule,
    tails: BTreeMap<SocketAddr, Vec<u8>>,
    pending: BTreeMap<SocketAddr, usize>,
}
impl Responder {
    fn new(rule: ReplyRule) -> Res<Self> {
        if rule.trigger.is_empty()
            || rule.trigger.len() > 4096
            || rule.response.is_empty()
            || rule.response.len() > 65507
        {
            return Err("触发串须为 1–4096 字节，应答须为 1–65507 字节".into());
        }
        Ok(Self {
            rule,
            tails: BTreeMap::new(),
            pending: BTreeMap::new(),
        })
    }
    fn received(&mut self, peer: SocketAddr, data: &[u8], stream: bool) {
        let pattern = &self.rule.trigger;
        let count = if stream {
            let tail = self.tails.entry(peer).or_default();
            tail.extend_from_slice(data);
            let mut count = 0;
            let mut pos = 0;
            for at in memchr::memmem::find_iter(&tail, pattern) {
                count += 1;
                pos = at + pattern.len();
            }
            let keep = (tail.len() - pos).min(pattern.len() - 1);
            tail.drain(..tail.len() - keep);
            count
        } else {
            usize::from(data == pattern)
        };
        if count > 0 {
            *self.pending.entry(peer).or_default() += count;
        }
    }
    fn forget(&mut self, peer: SocketAddr) {
        self.tails.remove(&peer);
        self.pending.remove(&peer);
    }
}
static NEXT_CONNECTION: AtomicU64 = AtomicU64::new(1);
#[derive(Clone, Serialize)]
struct Connection {
    id: u64,
    peer: SocketAddr,
    local: SocketAddr,
    connected_at: i64,
}
#[derive(Serialize)]
struct Line {
    id: u64,
    at: i64,
    kind: &'static str,
    peer: String,
    local: String,
    connection_id: Option<u64>,
    #[serde(rename = "hex", serialize_with = "serialize_hex")]
    data: Box<[u8]>,
    note: String,
}
#[derive(Default)]
struct Log {
    archive: archive::Archive,
    archiving: bool,
    framing: Option<Arc<Rule>>,
    decoders: BTreeMap<SocketAddr, Decoder>,
    connections: BTreeMap<SocketAddr, Connection>,
    capture: Capture,
    responder: Option<Responder>,
    stream: bool,
    live: bool,
    local: String,
    repeat: bool,
    tx: u64,
    rx: u64,
    serial: u64,
    lines: VecDeque<Arc<Line>>,
    size: usize,
}
impl Log {
    fn connect(&mut self, peer: SocketAddr, local: SocketAddr) {
        if self.connections.contains_key(&peer) {
            self.disconnect(peer, "同一端点已重新连接".into(), false);
        }
        let id = NEXT_CONNECTION.fetch_add(1, Ordering::Relaxed);
        self.connections.insert(
            peer,
            Connection {
                id,
                peer,
                local,
                connected_at: chrono::Local::now().timestamp_millis(),
            },
        );
        if self.framing.is_some() {
            self.decoders.insert(peer, Decoder::default());
        }
        self.record("SYS", Some(peer), &[], "TCP 已连接".into());
    }

    fn receive(&mut self, peer: SocketAddr, bytes: &[u8]) {
        self.record("RX", Some(peer), bytes, String::new());
        if let (Some(rule), Some(mut decoder)) = (self.framing.clone(), self.decoders.remove(&peer))
        {
            match decoder.feed(&rule, bytes, |frame| {
                self.record("FRAME", Some(peer), frame, String::new())
            }) {
                Ok(()) => {
                    self.decoders.insert(peer, decoder);
                }
                Err(reason) => self.record(
                    "FRAME_ERROR",
                    Some(peer),
                    &[],
                    format!("{reason}，此连接后续仅保留原始读取"),
                ),
            }
        }
    }

    fn disconnect(&mut self, peer: SocketAddr, reason: String, clean_eof: bool) {
        if let (Some(rule), Some(decoder)) = (self.framing.clone(), self.decoders.remove(&peer)) {
            let complete = clean_eof
                && decoder.finish(&rule, |frame| {
                    self.record("FRAME", Some(peer), frame, String::new())
                });
            if !complete && !decoder.pending_bytes().is_empty() {
                self.record(
                    "PARTIAL",
                    Some(peer),
                    decoder.pending_bytes(),
                    "连接结束时的残帧".into(),
                );
            }
        }
        if let Some(r) = &mut self.responder {
            r.forget(peer);
        }
        self.record("SYS", Some(peer), &[], reason);
        self.connections.remove(&peer);
    }

    fn target(&self, peer: SocketAddr, expected: Option<u64>) -> Res<Option<u64>> {
        let current = self.connections.get(&peer).map(|c| c.id);
        if expected.is_some() && expected != current {
            return Err(format!("{peer} 的目标连接已失效"));
        }
        if self.stream && current.is_none() {
            return Err(format!("{peer} 已断开"));
        }
        Ok(current)
    }

    fn gap(&self, after: u64) -> u64 {
        self.lines
            .front()
            .map_or(self.serial, |line| line.id - 1)
            .saturating_sub(after)
    }

    fn record(&mut self, kind: &'static str, peer: Option<SocketAddr>, data: &[u8], note: String) {
        match kind {
            "TX" => self.tx += data.len() as u64,
            "RX" => self.rx += data.len() as u64,
            _ => {}
        }
        self.serial += 1;
        let now = chrono::Local::now();
        if let Some(peer) = peer.filter(|_| kind == "RX") {
            self.capture.append(now, self.serial, peer, data);
            if let Some(rule) = &mut self.responder {
                rule.received(peer, data, self.stream);
            }
        }
        let conn = peer.and_then(|p| self.connections.get(&p));
        let local = conn.map_or_else(|| self.local.clone(), |c| c.local.to_string());
        let connection_id = conn.map(|c| c.id);
        let peer = peer.map(|p| p.to_string()).unwrap_or_default();
        if self.archiving && matches!(kind, "TX" | "RX" | "SYS") {
            self.archive.record(
                now.timestamp_millis(),
                &local,
                &peer,
                connection_id,
                kind,
                data,
                &note,
            );
        }
        // 始终保留连续后缀，超限记录也计入序号和缺口。
        if data.len() > MAX_PREVIEW_BYTES {
            self.lines.clear();
            self.size = 0;
            return;
        }
        while self.size + data.len() > MAX_PREVIEW_BYTES || self.lines.len() == MAX_PREVIEW_LINES {
            self.size -= self.lines.pop_front().unwrap().data.len();
        }
        self.size += data.len();
        self.lines.push_back(Arc::new(Line {
            id: self.serial,
            at: now.timestamp_millis(),
            kind,
            peer,
            local,
            connection_id,
            data: data.into(),
            note,
        }));
    }
}
enum Net {
    Udp(UdpSocket),
    Tcp {
        listener: Option<TcpListener>,
        streams: BTreeMap<SocketAddr, TcpStream>,
    },
}
impl Net {
    fn open(mode: &str, local: SocketAddr, remote: Option<SocketAddr>) -> Res<(Self, SocketAddr)> {
        match mode {
            "udp" => {
                let sock =
                    UdpSocket::bind(local).map_err(|e| crate::net::bind_message("UDP", local, &e))?;
                sock.set_nonblocking(true).map_err(err)?;
                let addr = sock.local_addr().map_err(err)?;
                Ok((Self::Udp(sock), addr))
            }
            "server" => {
                let listener =
                    TcpListener::bind(local).map_err(|e| crate::net::bind_message("TCP", local, &e))?;
                listener.set_nonblocking(true).map_err(err)?;
                let addr = listener.local_addr().map_err(err)?;
                Ok((
                    Self::Tcp {
                        listener: Some(listener),
                        streams: BTreeMap::new(),
                    },
                    addr,
                ))
            }
            "client" => {
                let peer = remote.ok_or("请输入远端地址")?;
                use socket2::{Domain, Protocol, Socket, Type};
                let sock = Socket::new(
                    Domain::for_address(local),
                    Type::STREAM,
                    Some(Protocol::TCP),
                )
                .map_err(err)?;
                sock.bind(&local.into())
                    .map_err(|e| crate::net::bind_message("TCP", local, &e))?;
                sock.connect_timeout(&peer.into(), Duration::from_secs(3))
                    .map_err(|e| {
                        let bound = sock
                            .local_addr()
                            .ok()
                            .and_then(|addr| addr.as_socket())
                            .unwrap_or(local);
                        format!("从 {bound} 连接 {peer} 失败：{e}")
                    })?;
                let stream: TcpStream = sock.into();
                stream.set_nonblocking(true).map_err(err)?;
                let addr = stream.local_addr().map_err(err)?;
                Ok((
                    Self::Tcp {
                        listener: None,
                        streams: BTreeMap::from([(peer, stream)]),
                    },
                    addr,
                ))
            }
            _ => Err("未知协议".into()),
        }
    }
    fn send(&mut self, peer: SocketAddr, data: &[u8]) -> Result<(), (usize, String)> {
        match self {
            Self::Udp(s) => s.send_to(data, peer).map(|_| ()).map_err(|e| (0, err(e))),
            Self::Tcp { streams, .. } => {
                let stream = streams
                    .get_mut(&peer)
                    .ok_or_else(|| (0, "对端已断开".to_string()))?;
                let deadline = Instant::now() + Duration::from_secs(1);
                let mut n = 0;
                while n < data.len() {
                    let reason = match stream.write(&data[n..]) {
                        Ok(0) => "对端已关闭".into(),
                        Ok(size) => {
                            n += size;
                            continue;
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e)
                            if e.kind() == io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            thread::sleep(Duration::from_millis(2));
                            continue;
                        }
                        Err(e) => err(e),
                    };
                    streams.remove(&peer);
                    return Err((
                        n,
                        format!(
                            "{peer} 已写入 {n}/{} 字节，连接已关闭：{reason}",
                            data.len()
                        ),
                    ));
                }
                Ok(())
            }
        }
    }
    fn read(&mut self, buf: &mut [u8], log: &Mutex<Log>) -> Res<bool> {
        match self {
            Self::Udp(sock) => {
                for _ in 0..32 {
                    match sock.recv_from(buf) {
                        Ok((n, peer)) => {
                            log.lock()
                                .record("RX", Some(peer), &buf[..n], String::new())
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e)
                            if matches!(
                                e.kind(),
                                io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionRefused
                            ) =>
                        {
                            log.lock().record("SYS", None, &[], err(e));
                            break;
                        }
                        Err(e) => return Err(err(e)),
                    }
                }
            }
            Self::Tcp { listener, streams } => {
                if let Some(s) = listener {
                    for _ in 0..8 {
                        match s.accept() {
                            Ok((sock, peer)) => {
                                sock.set_nonblocking(true).map_err(err)?;
                                log.lock().connect(peer, sock.local_addr().map_err(err)?);
                                streams.insert(peer, sock);
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(e) => return Err(err(e)),
                        }
                    }
                }
                streams.retain(|peer, s| {
                    for _ in 0..4 {
                        match s.read(buf) {
                            Ok(0) => {
                                log.lock().disconnect(*peer, "对端已断开".into(), true);
                                return false;
                            }
                            Ok(n) => log.lock().receive(*peer, &buf[..n]),
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                            Err(e) => {
                                log.lock().disconnect(*peer, err(e), false);
                                return false;
                            }
                        }
                    }
                    true
                });
                if listener.is_none() && streams.is_empty() {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }
}
struct Message {
    connection_id: Option<u64>,
    peer: SocketAddr,
    data: Vec<u8>,
    interval: Option<Duration>,
}
enum Op {
    Send(Message, Sender<Res<()>>),
    StopRepeat(Sender<()>),
    Close,
}
struct Worker {
    commands: Sender<Op>,
    join: JoinHandle<()>,
}
#[derive(Default)]
struct Session {
    worker: Option<Worker>,
    log: Arc<Mutex<Log>>,
    generation: u64,
}
#[derive(Default)]
pub struct Debugger(Mutex<Session>);
impl Debugger {
    pub(crate) fn activity(&self) -> Option<&'static str> {
        let session = self.0.lock();
        let log = session.log.lock();
        log.live.then_some(if log.repeat { "定时发送中" } else { "会话中" })
    }
}

fn write_message(net: &mut Net, msg: &mut Message, log: &Mutex<Log>, note: &str) -> Res<()> {
    msg.connection_id = log.lock().target(msg.peer, msg.connection_id)?;
    let res = net.send(msg.peer, &msg.data);
    let mut l = log.lock();
    match res {
        Ok(()) => {
            l.record("TX", Some(msg.peer), &msg.data, note.into());
            Ok(())
        }
        Err((written, reason)) => {
            if written > 0 {
                l.record("TX", Some(msg.peer), &msg.data[..written], note.into());
            }
            if l.stream {
                l.disconnect(msg.peer, reason.clone(), false);
            } else {
                l.record("SYS", Some(msg.peer), &[], reason.clone());
            }
            Err(reason)
        }
    }
}
fn run(mut net: Net, rx: Receiver<Op>, log: Arc<Mutex<Log>>) {
    let mut buf = vec![0; 65536];
    let mut repeat: Option<(Message, Instant)> = None;
    loop {
        match rx.recv_timeout(Duration::from_millis(8)) {
            Ok(Op::Close) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(Op::StopRepeat(reply)) => {
                repeat = None;
                log.lock().repeat = false;
                let _ = reply.send(());
            }
            Ok(Op::Send(mut msg, reply)) => {
                let res = write_message(&mut net, &mut msg, &log, "");
                if let Some(interval) = msg.interval.filter(|_| res.is_ok()) {
                    repeat = Some((msg, Instant::now() + interval));
                    log.lock().repeat = repeat.is_some();
                }
                let _ = reply.send(res);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if let Some((msg, next)) = &mut repeat {
            if Instant::now() >= *next {
                if write_message(&mut net, msg, &log, "").is_ok() {
                    *next = Instant::now() + msg.interval.unwrap()
                } else {
                    repeat = None
                }
            }
        }
        match net.read(&mut buf, &log) {
            Ok(true) => {}
            Ok(false) => break,
            Err(e) => {
                log.lock().record("SYS", None, &[], e);
                break;
            }
        }
        let reply = {
            let mut l = log.lock();
            if repeat
                .as_ref()
                .is_some_and(|(m, _)| l.target(m.peer, m.connection_id).is_err())
            {
                repeat = None;
            }
            l.repeat = repeat.is_some();
            l.responder.as_mut().and_then(|r| {
                let (&peer, count) = r.pending.iter_mut().next()?;
                *count -= 1;
                if *count == 0 {
                    r.pending.remove(&peer);
                }
                Some(Message {
                    peer,
                    data: r.rule.response.clone(),
                    connection_id: None,
                    interval: None,
                })
            })
        };
        if let Some(mut reply) = reply {
            if write_message(&mut net, &mut reply, &log, "自动应答").is_err() {
                if let Some(r) = &mut log.lock().responder {
                    r.forget(reply.peer);
                }
            }
        }
    }
    let mut l = log.lock();
    for peer in l.connections.keys().copied().collect::<Vec<_>>() {
        l.disconnect(peer, "本地关闭连接".into(), false);
    }
    l.live = false;
    l.capture.file = None;
    l.responder = None;
    l.repeat = false;

    l.record("SYS", None, &[], "会话已关闭".into());
    if l.archiving {
        let _ = l.archive.stop();
        l.archiving = false;
    }
}
fn stop(s: &mut Session) {
    if let Some(w) = s.worker.take() {
        let _ = w.commands.send(Op::Close);
        let _ = w.join.join();
    }
}
#[tauri::command]
pub async fn debug_open(
    state: tauri::State<'_, Arc<Debugger>>,
    mode: String,
    local: SocketAddr,
    remote: Option<SocketAddr>,
    capture_path: Option<String>,
    framing: Option<Framing>,
    rule: Option<ReplyRule>,
) -> Res<u64> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut s = state.0.lock();
        if s.log.lock().live {
            return Err("请先关闭当前会话".into());
        }
        stop(&mut s);
        if mode == "udp" && framing.is_some() {
            return Err("UDP 使用数据报边界，无需 TCP 拆帧".into());
        }
        let framing = framing.map(|f| f.compile().map(Arc::new)).transpose()?;
        let (net, addr) = Net::open(&mode, local, remote)?;
        let responder = rule.map(Responder::new).transpose()?;
        let mut capture = Capture::default();
        capture.change(capture_path)?;
        let log = Arc::new(Mutex::new(Log {
            stream: mode != "udp",
            capture,
            responder,
            local: addr.to_string(),
            live: true,
            framing,
            ..Default::default()
        }));
        {
            let mut l = log.lock();
            l.record("SYS", None, &[], "会话已打开".into());
            if let Net::Tcp { streams, .. } = &net {
                for (&peer, socket) in streams {
                    l.connect(peer, socket.local_addr().map_err(err)?);
                }
            }
        }
        let (tx, rx) = mpsc::channel();
        let shared = log.clone();
        let join = thread::Builder::new()
            .name("network-debug".into())
            .spawn(move || run(net, rx, shared))
            .map_err(err)?;
        s.worker = Some(Worker { commands: tx, join });
        s.log = log;
        s.generation += 1;
        Ok(s.generation)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn debug_close(state: tauri::State<'_, Arc<Debugger>>) -> Res<()> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || stop(&mut state.0.lock()))
        .await
        .map_err(err)
}
#[derive(Serialize)]
pub struct View {
    connections: Vec<Connection>,
    archiving: bool,
    archive_error: Option<String>,
    gap: u64,
    last: u64,
    recording: bool,
    capture_error: Option<String>,
    responding: bool,
    generation: u64,
    live: bool,
    repeat: bool,
    local: String,
    peers: Vec<SocketAddr>,
    tx: u64,
    rx: u64,
    first: u64,
    #[serde(serialize_with = "serialize_lines")]
    lines: Vec<Arc<Line>>,
}

fn serialize_lines<S: Serializer>(lines: &[Arc<Line>], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_seq(lines.iter().map(Arc::as_ref))
}

impl View {
    fn snapshot(l: &Log, generation: u64, after: u64) -> Self {
        let first = l.lines.front().map_or(0, |line| line.id);
        let start = after
            .saturating_sub(first.saturating_sub(1))
            .min(l.lines.len() as u64) as usize;
        Self {
            recording: l.capture.file.is_some(),
            capture_error: l.capture.failure.clone(),
            responding: l.responder.is_some(),
            generation,
            live: l.live,
            repeat: l.repeat,
            local: l.local.clone(),
            peers: l.connections.keys().copied().collect(),
            connections: l.connections.values().cloned().collect(),
            gap: l.gap(after),
            last: l.serial,
            archiving: l.archiving,
            archive_error: l.archive.error(),
            tx: l.tx,
            rx: l.rx,
            first,
            // 快照共享原始载荷，交由 Tauri 在释放锁后编码。
            lines: l.lines.range(start..).cloned().collect(),
        }
    }
}
#[tauri::command]
pub async fn debug_view(
    state: tauri::State<'_, Arc<Debugger>>,
    generation: u64,
    after: u64,
) -> Res<View> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let s = state.0.lock();
        let l = s.log.lock();
        let after = if generation == s.generation { after } else { 0 };
        View::snapshot(&l, s.generation, after)
    })
    .await
    .map_err(err)
}
#[tauri::command]
pub async fn debug_send(
    state: tauri::State<'_, Arc<Debugger>>,
    peer: SocketAddr,
    mut data: Vec<u8>,
    connection_id: Option<u64>,
    interval: Option<u64>,
    checksum: Option<crate::config::ChecksumAlgo>,
) -> Res<()> {
    if let Some(algorithm) = checksum {
        let width = crate::mutate::checksum::natural_width(algorithm);
        let value = crate::mutate::checksum::compute(algorithm, &data);
        // MODBUS 在传输中低字节在前，其他多字节校验使用网络字节序。
        if matches!(algorithm, crate::config::ChecksumAlgo::Crc16Modbus) {
            data.extend_from_slice(&value.to_le_bytes()[..width]);
        } else {
            data.extend_from_slice(&value.to_be_bytes()[8 - width..]);
        }
    }
    if data.is_empty() || data.len() > 65507 {
        return Err("单次发送长度须为 1 至 65507 字节".into());
    }
    if interval.is_some_and(|v| !(50..=3600000).contains(&v)) {
        return Err("发送周期须为 50 至 3600000 ms".into());
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();
        {
            let s = state.0.lock();
            s.worker
                .as_ref()
                .ok_or("会话未打开")?
                .commands
                .send(Op::Send(
                    Message {
                        connection_id,
                        peer,
                        data,
                        interval: interval.map(Duration::from_millis),
                    },
                    tx,
                ))
                .map_err(|_| "会话已关闭")?;
        }
        rx.recv().map_err(|_| "会话已关闭".to_string())?
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn debug_archive_set(
    state: tauri::State<'_, Arc<Debugger>>,
    path: Option<String>,
) -> Res<()> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let s = state.0.lock();
        let mut l = s.log.lock();
        match path {
            Some(path) => {
                if !l.live {
                    return Err("会话已关闭".into());
                }
                l.archive.start(path)?;
                l.archiving = true;
                l.record("SYS", None, &[], "会话归档已启用".into());
            }
            None => {
                if l.archiving {
                    l.record("SYS", None, &[], "会话归档已停止".into());
                }
                l.archiving = false;
                l.archive.stop()?;
            }
        }
        Ok(())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn debug_capture(
    state: tauri::State<'_, Arc<Debugger>>,
    path: Option<String>,
) -> Res<()> {
    let shared = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = shared.0.lock();
        let mut l = session.log.lock();
        if !l.live {
            return Err("会话已关闭".into());
        }
        l.capture.change(path)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn debug_reply_rule(
    state: tauri::State<'_, Arc<Debugger>>,
    rule: Option<ReplyRule>,
) -> Res<()> {
    let next = rule.map(Responder::new).transpose()?;
    let session = state.0.lock();
    let mut l = session.log.lock();
    if !l.live {
        return Err("会话已关闭".into());
    }
    l.responder = next;
    Ok(())
}
#[tauri::command]
pub fn debug_addresses() -> Res<Vec<(String, String)>> {
    let mut list = Vec::new();
    for nic in if_addrs::get_if_addrs().map_err(err)? {
        let ip = nic.ip();
        let address = match ip {
            std::net::IpAddr::V6(v)
                if v.segments()[0] & 0xffc0 == 0xfe80 && nic.index.is_some() =>
            {
                format!("{v}%{}", nic.index.unwrap())
            }
            _ => ip.to_string(),
        };
        list.push((nic.name, address));
    }
    list.sort();
    list.dedup();
    Ok(list)
}
#[tauri::command]
pub async fn debug_stop_repeat(state: tauri::State<'_, Arc<Debugger>>) -> Res<()> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (tx, rx) = mpsc::channel();
        if let Some(w) = &state.0.lock().worker {
            w.commands
                .send(Op::StopRepeat(tx))
                .map_err(|_| "会话已关闭")?;
        } else {
            return Ok(());
        }
        rx.recv().map_err(|_| "会话已关闭".to_string())
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_retains_a_second_of_long_packets_and_serializes_only_the_requested_suffix() {
        let mut log = Log::default();
        let packet = [0xAB; 1400];
        for _ in 0..4 {
            for _ in 0..200 {
                log.record("RX", None, &packet, String::new());
            }
            for _ in 0..5 {
                log.record("TX", None, &packet, String::new());
            }
        }
        let view = View::snapshot(&log, 1, 0);
        assert_eq!((view.first, view.last, view.gap), (1, 820, 0));
        assert_eq!(view.lines.len(), 820);
        assert_eq!((view.rx, view.tx), (800 * 1400, 20 * 1400));
        let view = View::snapshot(&log, 1, 615);
        assert_eq!(view.gap, 0);
        let json = serde_json::to_value(view).unwrap();
        let rows = json["lines"].as_array().unwrap();
        assert_eq!(rows.len(), 205);
        assert_eq!(rows[0]["id"], 616);
        assert_eq!(rows[0]["hex"], "AB".repeat(1400));
        assert_eq!(rows[204]["kind"], "TX");
        assert!(View::snapshot(&log, 1, 820).lines.is_empty());
    }

    #[test]
    fn preview_reports_byte_and_row_expiration_without_losing_totals() {
        let mut log = Log::default();
        let packet = vec![0xAB; 65507];
        let retained = MAX_PREVIEW_BYTES / packet.len();
        for _ in 0..retained + 6 {
            log.record("RX", None, &packet, String::new());
        }
        assert_eq!(log.rx, ((retained + 6) * packet.len()) as u64);
        assert_eq!(log.lines.len(), retained);
        assert_eq!(log.size, retained * packet.len());
        assert_eq!(log.lines.front().unwrap().id, 7);
        assert_eq!(log.gap(2), 4);
        assert_eq!(log.gap(6), 0);
        assert_eq!(View::snapshot(&log, 1, 7).lines[0].id, 8);
        let snapshot = View::snapshot(&log, 1, 6);
        for _ in 0..MAX_PREVIEW_LINES + 1 {
            log.record("SYS", None, &[], String::new());
        }
        let view = View::snapshot(&log, 1, snapshot.last);
        assert_eq!(view.lines.len(), MAX_PREVIEW_LINES);
        assert_eq!(view.gap, 1);
        assert_eq!(log.size, 0);
        assert_eq!(&*snapshot.lines[0].data, packet.as_slice());
    }

    #[test]
    fn preview_counts_expiration_with_an_empty_cache() {
        let mut log = Log::default();
        log.record("SYS", None, &[], String::new());
        log.record("RX", None, &vec![0; MAX_PREVIEW_BYTES + 1], String::new());
        let view = View::snapshot(&log, 1, 0);
        assert_eq!((view.first, view.last, view.gap), (0, 2, 2));
        assert!(view.lines.is_empty());
        assert_eq!(View::snapshot(&log, 1, 1).gap, 1);
        assert_eq!(View::snapshot(&log, 1, u64::MAX).gap, 0);
        log.record("SYS", None, &[], String::new());
        let view = View::snapshot(&log, 1, view.last);
        assert_eq!((view.first, view.last, view.gap), (3, 3, 0));
        assert_eq!(view.lines[0].id, 3);
    }

    #[test]
    fn preview_keeps_a_maximum_frame_through_disconnect() {
        let size = crate::receiver::framing::MAX_FRAME;
        let peer = "127.0.0.1:1234".parse().unwrap();
        let mut log = Log {
            framing: Some(Arc::new(Framing::Fixed { size }.compile().unwrap())),
            ..Log::default()
        };
        log.connect(peer, loopback());
        log.receive(peer, &vec![0xFE; size]);
        log.disconnect(peer, "EOF".into(), true);
        let view = View::snapshot(&log, 1, 2);
        let rows = serde_json::to_value(&view).unwrap();
        assert_eq!(rows["lines"][0]["kind"], "FRAME");
        assert_eq!(rows["lines"][0]["hex"], "FE".repeat(size));
        assert_eq!(rows["lines"][1]["kind"], "SYS");
    }

    fn loopback() -> SocketAddr {
        "127.0.0.1:0".parse().unwrap()
    }

    fn wait_until(mut predicate: impl FnMut() -> bool) {
        let until = Instant::now() + Duration::from_secs(3);
        while !predicate() {
            assert!(Instant::now() < until, "回环通信超时");
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn tcp_loopback_isolates_targets_decoders_and_repeat() {
        let (net, local) = Net::open("server", loopback(), None).unwrap();
        let log = Arc::new(Mutex::new(Log {
            stream: true,
            live: true,
            local: local.to_string(),
            framing: Some(Arc::new(Framing::Fixed { size: 2 }.compile().unwrap())),
            responder: Some(
                Responder::new(ReplyRule {
                    trigger: vec![1, 2],
                    response: vec![42],
                })
                .unwrap(),
            ),
            ..Log::default()
        }));
        let (tx, rx) = mpsc::channel();
        let shared = log.clone();
        let worker = thread::spawn(move || run(net, rx, shared));
        let mut a = TcpStream::connect(local).unwrap();
        let mut b = TcpStream::connect(local).unwrap();
        a.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let peer = a.local_addr().unwrap();
        let other_peer = b.local_addr().unwrap();
        wait_until(|| log.lock().connections.len() == 2);
        let id = log.lock().connections[&peer].id;
        let other_id = log.lock().connections[&other_peer].id;
        assert_ne!(id, other_id);

        a.write_all(&[1]).unwrap();
        b.write_all(&[8]).unwrap();
        wait_until(|| log.lock().rx == 2);
        a.write_all(&[2, 3, 4, 5]).unwrap();
        b.write_all(&[9]).unwrap();
        let mut byte = [0];
        a.read_exact(&mut byte).unwrap();
        assert_eq!(byte, [42]);

        let send = |peer, connection_id, interval| {
            let (ack, reply) = mpsc::channel();
            tx.send(Op::Send(
                Message {
                    peer,
                    connection_id,
                    data: vec![23],
                    interval,
                },
                ack,
            ))
            .unwrap();
            reply.recv_timeout(Duration::from_secs(3)).unwrap()
        };
        assert!(send(other_peer, Some(id), None).is_err());
        // 旧调用方省略 ID，周期任务仍绑定到首次发送命中的连接。
        send(peer, None, Some(Duration::from_secs(3600))).unwrap();
        a.read_exact(&mut byte).unwrap();
        assert_eq!(byte, [23]);
        drop(a);
        wait_until(|| {
            let l = log.lock();
            !l.repeat && !l.connections.contains_key(&peer)
        });
        assert!(send(peer, Some(id), None).is_err());
        let l = log.lock();
        assert_eq!(l.tx, 2);
        assert_eq!(l.rx, 7);
        let pieces = |kind, id| {
            l.lines
                .iter()
                .filter(|r| r.kind == kind && r.connection_id == Some(id))
                .map(|r| encode_hex(&r.data))
                .collect::<Vec<_>>()
        };
        assert_eq!(pieces("FRAME", id), ["0102", "0304"]);
        assert_eq!(pieces("FRAME", other_id), ["0809"]);
        assert_eq!(pieces("PARTIAL", id), ["05"]);
        assert!(l
            .lines
            .iter()
            .filter(|r| r.connection_id.is_some())
            .all(|r| r.local == local.to_string()));
        drop(l);
        tx.send(Op::Close).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn reused_endpoint_invalidates_identity_and_discards_pending_replies() {
        let peer = "127.0.0.1:1234".parse().unwrap();
        let mut l = Log {
            stream: true,
            responder: Some(
                Responder::new(ReplyRule {
                    trigger: vec![1, 2],
                    response: vec![9],
                })
                .unwrap(),
            ),
            ..Log::default()
        };
        l.connect(peer, loopback());
        let old = l.connections[&peer].id;
        l.receive(peer, &[1, 2, 1]);
        l.connect(peer, loopback());
        let current = l.connections[&peer].id;
        assert_ne!(old, current);
        assert!(l.target(peer, Some(old)).is_err());
        assert_eq!(l.target(peer, None).unwrap(), Some(current));
        l.receive(peer, &[2]);
        assert!(l.responder.unwrap().pending.is_empty());
        assert_eq!(l.lines[2].connection_id, Some(old));
    }

    #[test]
    fn sync_and_length_framing_preserve_raw_reads_and_errors() {
        let peer = "127.0.0.1:1234".parse().unwrap();
        let check = |framing: Framing, chunks: &[&[u8]], expected: &[(&str, &str)]| {
            let mut l = Log {
                stream: true,
                framing: Some(Arc::new(framing.compile().unwrap())),
                ..Log::default()
            };
            l.connect(peer, loopback());
            for bytes in chunks {
                l.receive(peer, bytes);
            }
            l.disconnect(peer, "EOF".into(), true);
            assert_eq!(l.rx as usize, chunks.iter().map(|c| c.len()).sum::<usize>());
            assert_eq!(
                l.lines.iter().filter(|r| r.kind == "RX").count(),
                chunks.len()
            );
            let decoded: Vec<_> = l
                .lines
                .iter()
                .filter(|r| matches!(r.kind, "FRAME" | "PARTIAL" | "FRAME_ERROR"))
                .map(|r| (r.kind, encode_hex(&r.data)))
                .collect();
            assert!(decoded
                .iter()
                .map(|(kind, hex)| (*kind, hex.as_str()))
                .eq(expected.iter().copied()));
        };
        check(
            Framing::Sync {
                header: "AA55".into(),
            },
            &[&[0xAA], &[0x55, 1, 0xAA, 0x55, 2]],
            &[("FRAME", "AA5501"), ("FRAME", "AA5502")],
        );
        let length = Framing::Length {
            offset: 0,
            width: 1,
            little: false,
            payload: false,
            adjustment: 0,
        };
        check(
            length.clone(),
            &[&[2], &[4, 2, 5, 3, 6]],
            &[("FRAME", "0204"), ("FRAME", "0205"), ("PARTIAL", "0306")],
        );
        check(
            length,
            &[&[2, 4, 0], &[2, 5]],
            &[("FRAME", "0204"), ("FRAME_ERROR", "")],
        );
    }

    #[test]
    fn archive_includes_only_original_traffic_and_connection_events() {
        let path = std::env::temp_dir().join(format!(
            "debug-net-archive-{}-{}.jsonl",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        let mut log = Log {
            stream: true,
            framing: Some(Arc::new(Framing::Fixed { size: 2 }.compile().unwrap())),
            ..Log::default()
        };
        log.archive.start(path.to_str().unwrap().into()).unwrap();
        log.archiving = true;
        let local = "127.0.0.1:4321".parse().unwrap();
        let peer = "127.0.0.1:1234".parse().unwrap();
        log.connect(peer, local);
        let id = log.connections[&peer].id;
        log.receive(peer, &[255, 0, 1]);
        log.record("TX", Some(peer), &[9], String::new());
        log.disconnect(peer, "EOF".into(), true);
        log.archive.stop().unwrap();
        let result = tauri::async_runtime::block_on(archive::debug_archive_page(
            path.to_str().unwrap().into(),
            0,
            "".into(),
            "".into(),
            Some(id),
        ));
        std::fs::remove_file(&path).unwrap();
        let page = serde_json::to_value(result.unwrap()).unwrap();
        let rows = page["rows"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .map(|r| r["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["SYS", "RX", "TX", "SYS"]
        );
        assert_eq!(rows[1]["hex"], "FF0001");
        assert_eq!(rows[2]["hex"], "09");
        assert!(rows.iter().all(|r| r["local"] == local.to_string()
            && r["peer"] == peer.to_string()
            && r["connection"] == id));
    }
}
