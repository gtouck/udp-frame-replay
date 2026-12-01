use super::{
    framing::{Decoder, Rule},
    publish, Log, Snapshot,
};
use parking_lot::Mutex;
use std::{
    io::{self, Read},
    net::{SocketAddr, TcpListener, TcpStream},
    thread,
    time::Duration,
};

pub(super) struct Client {
    stream: TcpStream,
    source: SocketAddr,
    decoder: Decoder,
}

impl Client {
    pub(super) fn new(stream: TcpStream, source: SocketAddr) -> io::Result<Self> {
        stream.set_nonblocking(true)?;
        Ok(Self {
            stream,
            source,
            decoder: Decoder::default(),
        })
    }
}
pub(super) fn poll(
    listener: Option<&TcpListener>,
    rule: &Rule,
    clients: &mut Vec<Client>,
    data: &Mutex<Snapshot>,
    log: &Log,
) -> io::Result<()> {
    let mut busy = false;
    // 每轮限制接入和单连接读取量，持续发送的客户端也要给其他连接留出时间。
    if let Some(listener) = listener {
        for _ in 0..16 {
            if clients.len() >= 128 {
                break;
            }
            match listener.accept() {
                Ok((stream, source)) => {
                    clients.push(Client::new(stream, source)?);
                    busy = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
                    ) =>
                {
                    continue
                }
                Err(e) => return Err(e),
            }
        }
    }
    let mut buf = [0; 16384];
    clients.retain_mut(|client| {
        let source = client.source;
        let emit = |frame: &[u8]| publish(data, log, source, frame);
        let issue = match client.stream.read(&mut buf) {
            Ok(0) => {
                if client.decoder.finish(rule, emit) {
                    return false;
                }
                "连接结束时有未完成的帧".to_string()
            }
            Ok(n) => {
                busy = true;
                data.lock().received(source, n);
                match client.decoder.feed(rule, &buf[..n], emit) {
                    Ok(()) => return true,
                    Err(e) => e,
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                return true
            }
            Err(e) => format!("连接读取失败：{e}"),
        };
        let mut state = data.lock();
        state.decode_errors += 1;
        state.error = Some(format!("{source}：{issue}"));
        false
    });
    data.lock().connections = clients.len();
    if !busy {
        thread::sleep(Duration::from_millis(2));
    }
    Ok(())
}
