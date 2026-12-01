//! 网络层：UDP 单播与组播发送。

pub mod udp;

pub use udp::{list_interfaces, InterfaceInfo, NetError, SendFail, UdpSender};

use crate::config::{TargetConfig, TargetKind};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    io::{self, Write},
    net::{SocketAddr, TcpStream},
    time::Duration,
};

pub enum Channel {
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
impl Channel {
    pub fn check(cfg: &TargetConfig) -> Result<(), NetError> {
        if matches!(cfg.kind, TargetKind::Tcp { .. }) {
            tcp_socket(cfg)?;
        } else {
            UdpSender::build(cfg)?;
        }
        Ok(())
    }
    pub fn open(cfg: &TargetConfig) -> Result<Self, NetError> {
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
    pub fn description(&self) -> String {
        match self {
            Self::Udp(s) => s.description.clone(),
            Self::Tcp(_, addr) => format!("TCP → {addr}"),
        }
    }
    pub fn local_addr(&self) -> Option<SocketAddr> {
        match self {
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
