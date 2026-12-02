//! 网络层：UDP 单播与组播发送。

pub mod udp;

pub use udp::{list_interfaces, InterfaceInfo, NetError, SendFail, UdpSender};

use crate::config::{TargetConfig, TargetKind};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    io::{self, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    time::Duration,
};

pub(crate) fn bind_message(protocol: &str, addr: SocketAddr, e: &io::Error) -> String {
    if e.kind() == io::ErrorKind::AddrInUse && addr.port() != 0 {
        format!("本地 {protocol} 端口 {} 已被占用（{addr}）：{e}", addr.port())
    } else {
        format!("绑定 {protocol} {addr} 失败：{e}")
    }
}

pub enum Channel {
    Listening(TcpListener),
    Udp(UdpSender),
    Tcp(TcpStream, SocketAddr),
}
fn tcp_socket(cfg: &TargetConfig) -> Result<(Socket, SocketAddr), NetError> {
    let addr = udp::resolve_dest(&cfg.kind)?;
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    udp::bind_local(&socket, cfg, addr.is_ipv4())?;
    if let Some(size) = cfg.send_buffer_bytes {
        socket.set_send_buffer_size(size)?;
    }
    Ok((socket, addr))
}
fn server_socket(cfg: &TargetConfig, port: u16) -> Result<Socket, NetError> {
    let ip = cfg
        .bind_addr
        .as_deref()
        .filter(|v| !v.is_empty())
        .unwrap_or("0.0.0.0");
    let addr = SocketAddr::new(
        ip.parse()
            .map_err(|_| NetError::BadBindAddress(ip.into()))?,
        port,
    );
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))?;
    if let Some(size) = cfg.send_buffer_bytes {
        socket.set_send_buffer_size(size)?;
    }
    socket.bind(&addr.into()).map_err(|source| NetError::Bind {
        message: bind_message("TCP", addr, &source),
        source,
    })?;
    Ok(socket)
}
impl Channel {
    pub fn check(cfg: &TargetConfig) -> Result<(), NetError> {
        if let TargetKind::TcpServer { port } = cfg.kind {
            server_socket(cfg, port)?;
        } else if matches!(cfg.kind, TargetKind::Tcp { .. }) {
            tcp_socket(cfg)?;
        } else {
            UdpSender::build(cfg)?;
        }
        Ok(())
    }
    pub fn open(cfg: &TargetConfig) -> Result<Self, NetError> {
        if let TargetKind::TcpServer { port } = cfg.kind {
            let socket = server_socket(cfg, port)?;
            socket.listen(1)?;
            socket.set_nonblocking(true)?;
            return Ok(Self::Listening(socket.into()));
        }
        if !matches!(cfg.kind, TargetKind::Tcp { .. }) {
            return UdpSender::build(cfg).map(Self::Udp);
        }
        let (socket, addr) = tcp_socket(cfg)?;
        socket.connect_timeout(&addr.into(), Duration::from_secs(5))?;
        let stream: TcpStream = socket.into();
        stream.set_nodelay(true)?;
        stream.set_write_timeout(Some(Duration::from_millis(100)))?;
        Ok(Self::Tcp(stream, addr))
    }
    pub fn accept_client(&mut self, stop: impl Fn() -> bool) -> io::Result<Option<SocketAddr>> {
        let Self::Listening(listener) = self else {
            return Ok(None);
        };
        while !stop() {
            match listener.accept() {
                Ok((stream, addr)) => {
                    stream.set_nonblocking(false)?;
                    stream.set_nodelay(true)?;
                    stream.set_write_timeout(Some(Duration::from_millis(100)))?;
                    *self = Self::Tcp(stream, addr);
                    return Ok(Some(addr));
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10))
                }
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
        Ok(None)
    }
    pub fn description(&self) -> String {
        match self {
            Self::Listening(s) => {
                format!("TCP 服务端 · {}", s.local_addr().expect("已绑定监听地址"))
            }
            Self::Udp(s) => s.description.clone(),
            Self::Tcp(_, addr) => format!("TCP → {addr}"),
        }
    }
    pub fn local_addr(&self) -> Option<SocketAddr> {
        match self {
            Self::Listening(s) => s.local_addr().ok(),
            Self::Udp(s) => s.local_addr(),
            Self::Tcp(s, _) => s.local_addr().ok(),
        }
    }
    pub fn send(
        &self,
        buf: &[u8],
        retries: u32,
        stop: impl Fn() -> bool,
    ) -> Result<usize, SendFail> {
        let mut stream = match self {
            Self::Listening(_) => return Err(SendFail::Io(io::ErrorKind::NotConnected)),
            Self::Udp(s) => return s.send(buf, retries),
            Self::Tcp(s, _) => s,
        };
        let mut remaining = buf;
        while !remaining.is_empty() {
            if stop() {
                return Err(SendFail::Io(io::ErrorKind::Interrupted));
            }
            match stream.write(remaining) {
                Ok(0) => return Err(SendFail::Io(io::ErrorKind::WriteZero)),
                Ok(n) => remaining = &remaining[n..],
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::TimedOut
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(e) => return Err(SendFail::Io(e.kind())),
            }
        }
        Ok(buf.len())
    }
}
