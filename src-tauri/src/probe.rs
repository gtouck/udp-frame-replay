use serde::Serialize;
use std::{
    io::ErrorKind,
    net::{IpAddr, SocketAddr, TcpStream},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[derive(Serialize)]
pub struct Outcome {
    status: &'static str,
    ms: Option<f64>,
    detail: String,
}

fn result(status: &'static str, ms: Option<f64>, detail: impl Into<String>) -> Outcome {
    Outcome {
        status,
        ms,
        detail: detail.into(),
    }
}

fn tcp(addr: SocketAddr, timeout: Duration) -> Outcome {
    let start = Instant::now();
    match TcpStream::connect_timeout(&addr, timeout) {
        Ok(_) => result(
            "connected",
            Some(start.elapsed().as_secs_f64() * 1000.0),
            "TCP 握手成功",
        ),
        Err(e) => {
            let status = match e.kind() {
                ErrorKind::ConnectionRefused => "refused",
                ErrorKind::TimedOut | ErrorKind::WouldBlock => "timeout",
                _ => "error",
            };
            result(status, None, e.to_string())
        }
    }
}

#[cfg(windows)]
fn ping_command(ip: IpAddr, timeout: Duration) -> Command {
    use std::os::windows::process::CommandExt;
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let mut cmd = Command::new(
        std::path::PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
    );
    // 使用系统 Ping API 的状态码，避免依赖本机语言或将中间路由器的错误响应算作成功。
    cmd.creation_flags(0x08000000).args(["-NoProfile","-NonInteractive","-Command",
        "$ErrorActionPreference='Stop'; $p=New-Object System.Net.NetworkInformation.Ping; try { $r=$p.Send([Net.IPAddress]::Parse($env:PROBE_TARGET),[int]$env:PROBE_MS); Write-Output ($r.Status.ToString()+' '+$r.RoundtripTime) } finally { $p.Dispose() }"])
        .env("PROBE_TARGET", ip.to_string()).env("PROBE_MS", timeout.as_millis().to_string());
    cmd
}

#[cfg(not(windows))]
fn ping_command(ip: IpAddr, _: Duration) -> Command {
    #[cfg(target_os = "macos")]
    let program = if ip.is_ipv6() {
        "/sbin/ping6"
    } else {
        "/sbin/ping"
    };
    #[cfg(not(target_os = "macos"))]
    let program = "ping";
    let mut cmd = Command::new(program);
    cmd.env("LC_ALL", "C")
        .args(["-n", "-c", "1"])
        .arg(ip.to_string());
    cmd
}

fn ping(ip: IpAddr, timeout: Duration) -> Result<Outcome, String> {
    let mut child = ping_command(ip, timeout)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动系统 Ping：{e}"))?;
    // Windows 另留进程启动时间；传给 Ping API 的应答超时独立计算。
    let deadline = Instant::now()
        + timeout
        + if cfg!(windows) {
            Duration::from_secs(3)
        } else {
            Duration::ZERO
        };
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(result("timeout", None, "未在时限内获得 ICMP 应答"));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&output.stdout);
    if !output.status.success() {
        #[cfg(not(windows))]
        if output.stderr.is_empty() {
            return Ok(result("noReply", None, "未收到目标的 ICMP 回显应答"));
        }
        return Err(format!(
            "系统 Ping 执行失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    #[cfg(windows)]
    {
        let mut fields = text.split_whitespace();
        let state = fields.next().unwrap_or("");
        match state {
            "Success" => Ok(result(
                "reply",
                fields.next().and_then(|v| v.parse().ok()),
                "收到 ICMP 回显应答",
            )),
            "TimedOut" => Ok(result("timeout", None, "未在时限内获得 ICMP 应答")),
            _ => Ok(result("noReply", None, format!("系统 ICMP 状态：{state}"))),
        }
    }
    #[cfg(not(windows))]
    {
        let ms = text.lines().find_map(|line| {
            line.split_once("time=")
                .and_then(|(_, rest)| rest.split_whitespace().next()?.parse().ok())
        });
        Ok(result("reply", ms, "收到 ICMP 回显应答"))
    }
}

#[tauri::command]
pub async fn probe_target(
    ip: String,
    port: Option<u16>,
    timeout_ms: u64,
) -> Result<Outcome, String> {
    let ip: IpAddr = ip
        .trim()
        .parse()
        .map_err(|_| "请输入有效的 IPv4 或 IPv6 地址")?;
    if ip.is_unspecified() || ip.is_multicast() || ip == IpAddr::V4(std::net::Ipv4Addr::BROADCAST) {
        return Err("请输入单个目标主机的 IP 地址".into());
    }
    if port == Some(0) || !(100..=10000).contains(&timeout_ms) {
        return Err("端口或超时时间超出范围".into());
    }
    let timeout = Duration::from_millis(timeout_ms);
    tauri::async_runtime::spawn_blocking(move || match port {
        Some(p) => Ok(tcp(SocketAddr::new(ip, p), timeout)),
        None => ping(ip, timeout),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn loopback_tcp_open_and_closed() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        assert_eq!(tcp(addr, Duration::from_secs(3)).status, "connected");
        drop(listener);
        assert_eq!(tcp(addr, Duration::from_secs(3)).status, "refused");
    }
}
