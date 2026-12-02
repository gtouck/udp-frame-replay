//! 读取本机套接字表，保留 IPv4、IPv6 绑定地址及系统可见的进程信息。
use serde::{Deserialize, Serialize};
use std::process::Command;
#[derive(Deserialize, Serialize)]
pub struct Port {
    protocol: String,
    address: String,
    port: u16,
    remote: String,
    state: String,
    pid: Option<u32>,
    process: String,
}
fn endpoint(s: &str) -> Option<(&str, u16)> {
    let (addr, p) = s.rsplit_once(':')?;
    Some((
        addr.trim_start_matches('[').trim_end_matches(']'),
        p.parse().ok()?,
    ))
}
fn output(mut cmd: Command) -> Result<String, String> {
    let result = cmd.output().map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&result.stdout).into_owned())
}
#[cfg(windows)]
fn snapshot() -> Result<Vec<Port>, String> {
    use std::os::windows::process::CommandExt;
    let root = std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or("缺少系统目录")?)
        .join("System32");
    let mut proc = Command::new(root.join("WindowsPowerShell/v1.0/powershell.exe"));
    proc.creation_flags(0x08000000).args(["-NoProfile","-NonInteractive","-Command",
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-Process | ForEach-Object { Write-Output ($_.Id.ToString() + [char]9 + $_.ProcessName) }"]);
    let names = output(proc).unwrap_or_default();
    let names: std::collections::HashMap<u32, &str> = names
        .lines()
        .filter_map(|line| {
            let (p, n) = line.split_once('\t')?;
            Some((p.parse().ok()?, n))
        })
        .collect();
    let mut cmd = Command::new(root.join("netstat.exe"));
    cmd.creation_flags(0x08000000).arg("-ano");
    let mut rows = Vec::new();
    for line in output(cmd)?.lines() {
        let v: Vec<_> = line.split_whitespace().collect();
        if !matches!(v.first(), Some(&"TCP" | &"UDP")) || v.len() < 4 {
            continue;
        }
        let Some((addr, p)) = endpoint(v[1]) else {
            continue;
        };
        let pid = v.last().and_then(|s| s.parse().ok());
        let (remote, state) = if v[0] == "UDP" {
            ("", "BOUND")
        } else if endpoint(v[2]).is_some_and(|(_, p)| p == 0) {
            ("", "LISTEN")
        } else {
            (v[2], v[3])
        };
        rows.push(Port {
            protocol: v[0].into(),
            address: addr.into(),
            port: p,
            remote: remote.into(),
            state: state.into(),
            pid,
            process: pid
                .and_then(|p| names.get(&p))
                .copied()
                .unwrap_or("")
                .into(),
        });
    }
    Ok(rows)
}

#[cfg(target_os = "linux")]
fn snapshot() -> Result<Vec<Port>, String> {
    let mut cmd = Command::new("ss");
    cmd.args(["-H", "-n", "-t", "-u", "-a", "-p"]);
    let text = output(cmd)?;
    let mut rows = Vec::new();
    for line in text.lines() {
        let f: Vec<_> = line.split_whitespace().collect();
        if f.len() < 6 {
            continue;
        }
        let Some((addr, port)) = endpoint(f[4]) else {
            continue;
        };
        let (pid, process) = line
            .split_once("users:((\"")
            .and_then(|(_, s)| s.split_once("\",pid="))
            .map(|(name, p)| (p.split(',').next().and_then(|n| n.parse().ok()), name))
            .unwrap_or((None, ""));
        let state = if f[0] == "udp" && f[1] == "UNCONN" {
            "BOUND"
        } else {
            f[1]
        };
        rows.push(Port {
            protocol: f[0].to_uppercase(),
            address: addr.into(),
            port,
            remote: if matches!(state, "LISTEN" | "BOUND") {
                String::new()
            } else {
                f[5].into()
            },
            state: state.into(),
            pid,
            process: process.into(),
        });
    }
    Ok(rows)
}

#[cfg(target_os = "macos")]
fn snapshot() -> Result<Vec<Port>, String> {
    let mut cmd = Command::new("/usr/sbin/lsof");
    cmd.args(["-nP", "-iTCP", "-iUDP", "-FpcfPnT"]);
    let text = output(cmd)?;
    let mut rows: Vec<Port> = Vec::new();
    let (mut pid, mut name, mut proto, mut current) = (None, "", "", None::<usize>);
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let (tag, s) = line.split_at(1);
        match tag {
            "p" => {
                pid = s.parse().ok();
                name = "";
                current = None
            }
            "c" => name = s,
            "f" => {
                proto = "";
                current = None
            }
            "P" => proto = s,
            "n" => {
                if !matches!(proto, "TCP" | "UDP") {
                    continue;
                }
                let (local, remote) = s.split_once("->").unwrap_or((s, ""));
                if let Some((addr, port)) = endpoint(local) {
                    current = Some(rows.len());
                    rows.push(Port {
                        protocol: proto.into(),
                        address: addr.into(),
                        port,
                        remote: remote.into(),
                        state: if proto == "UDP" {
                            "BOUND".into()
                        } else {
                            String::new()
                        },
                        pid,
                        process: name.into(),
                    });
                }
            }
            "T" => {
                if let (Some(index), Some(state)) = (current, s.strip_prefix("ST=")) {
                    rows[index].state = state.into()
                }
            }
            _ => {}
        }
    }
    Ok(rows)
}
#[tauri::command]
pub async fn local_ports() -> Result<Vec<Port>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut rows = snapshot()?;
        rows.sort_by(|a, b| {
            (a.port, &a.protocol, &a.address, a.pid).cmp(&(b.port, &b.protocol, &b.address, b.pid))
        });
        Ok(rows)
    })
    .await
    .map_err(|e| e.to_string())?
}
