//! 网段边界由所选网卡的实际地址和掩码确定，分批扫描便于中止和显示进度。
use serde::Serialize;
use std::net::Ipv4Addr;

#[derive(Serialize)]
pub struct Adapter {
    name: String,
    ip: Ipv4Addr,
    cidr: String,
}
fn mask(prefix: u32) -> u32 {
    u32::MAX.checked_shl(32 - prefix).unwrap_or(0)
}
#[tauri::command]
pub fn scan_adapters() -> Result<Vec<Adapter>, String> {
    let mut list = Vec::new();
    for nic in if_addrs::get_if_addrs().map_err(|e| e.to_string())? {
        if let if_addrs::IfAddr::V4(a) = nic.addr {
            let prefix = u32::from(a.netmask).leading_ones();
            if a.ip.is_unspecified() || mask(prefix) != u32::from(a.netmask) {
                continue;
            }
            list.push(Adapter {
                name: nic.name,
                ip: a.ip,
                cidr: format!(
                    "{}/{}",
                    Ipv4Addr::from(u32::from(a.ip) & mask(prefix)),
                    prefix
                ),
            });
        }
    }
    list.sort_by_key(|n| (n.ip.is_loopback(), n.ip));
    Ok(list)
}
fn subnet(cidr: &str) -> Result<(u32, u32), String> {
    let (ip, p) = cidr
        .trim()
        .split_once('/')
        .ok_or("请输入 IPv4 网段，例如 192.168.1.0/24")?;
    let ip = ip.parse::<Ipv4Addr>().map_err(|_| "网段地址无效")?;
    let prefix = p
        .parse::<u32>()
        .ok()
        .filter(|p| *p <= 32)
        .ok_or("前缀长度须为 0 至 32")?;
    Ok((u32::from(ip) & mask(prefix), prefix))
}
#[derive(Serialize)]
pub struct Plan {
    first: u32,
    last: u32,
}
fn plan(adapter: &Adapter, cidr: &str) -> Result<Plan, String> {
    let (net, p) = subnet(cidr)?;
    let (local, lp) = subnet(&adapter.cidr)?;
    if p < lp || net & mask(lp) != local {
        return Err("扫描范围必须在所选网卡的本地网段内".into());
    }
    let skip = u32::from(p < 31);
    Ok(Plan {
        first: net + skip,
        last: (net | !mask(p)) - skip,
    })
}
fn adapter(ip: Ipv4Addr) -> Result<Adapter, String> {
    scan_adapters()?
        .into_iter()
        .find(|a| a.ip == ip)
        .ok_or("网卡地址已变化，请刷新网卡".into())
}
#[tauri::command]
pub fn scan_plan(ip: Ipv4Addr, cidr: String) -> Result<Plan, String> {
    plan(&adapter(ip)?, &cidr)
}

#[derive(Serialize)]
pub struct Found {
    ip: Ipv4Addr,
    mac: String,
    evidence: &'static str,
    at: i64,
}
#[cfg(windows)]
fn discover(source: &Adapter, target: Ipv4Addr) -> Result<Option<(String, &'static str)>, String> {
    #[link(name = "iphlpapi")]
    extern "system" {
        fn SendARP(dest: u32, src: u32, mac: *mut u32, length: *mut u32) -> u32;
    }
    let mut words = [0u32; 2];
    let mut length = 8;
    let status = unsafe {
        SendARP(
            u32::from_ne_bytes(target.octets()),
            u32::from_ne_bytes(source.ip.octets()),
            words.as_mut_ptr(),
            &mut length,
        )
    };
    if status == 0 && (1..=8).contains(&length) {
        let mac = words
            .iter()
            .flat_map(|w| w.to_ne_bytes())
            .take(length as usize)
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(":");
        return Ok(Some((mac, "ARP 应答")));
    }
    match status {
        31 | 67 | 1168 | 1231 | 0 => Ok(None),
        code => Err(format!(
            "ARP 查询失败：{}",
            std::io::Error::from_raw_os_error(code as i32)
        )),
    }
}
#[cfg(not(windows))]
fn discover(source: &Adapter, target: Ipv4Addr) -> Result<Option<(String, &'static str)>, String> {
    use std::process::Command;
    let ip = target.to_string();
    #[cfg(target_os = "macos")]
    let output = Command::new("/sbin/ping")
        .args([
            "-n",
            "-c",
            "1",
            "-W",
            "1000",
            "-S",
            &source.ip.to_string(),
            &ip,
        ])
        .output();
    #[cfg(not(target_os = "macos"))]
    let output = Command::new("ping")
        .args(["-n", "-c", "1", "-W", "1", "-I", &source.name, &ip])
        .output();
    let out = output.map_err(|e| format!("无法运行 ping：{e}"))?;
    #[cfg(target_os = "macos")]
    let mac = Command::new("/usr/sbin/arp")
        .args(["-n", &ip])
        .output()
        .ok()
        .and_then(|o| {
            let text = String::from_utf8_lossy(&o.stdout);
            let fields: Vec<_> = text.split_whitespace().collect();
            fields
                .windows(2)
                .any(|w| w == ["on", source.name.as_str()])
                .then(|| fields.get(3).copied().unwrap_or("").to_string())
        });
    #[cfg(not(target_os = "macos"))]
    let mac = std::fs::read_to_string("/proc/net/arp").ok().and_then(|s| {
        s.lines().find_map(|line| {
            let v: Vec<_> = line.split_whitespace().collect();
            (v.len() == 6 && v[0] == ip && v[5] == source.name && v[2] == "0x2")
                .then(|| v[3].to_string())
        })
    });
    let mac = mac
        .filter(|v| {
            v.split(':').count() == 6 && v.split(':').all(|n| u8::from_str_radix(n, 16).is_ok())
        })
        .unwrap_or_default();
    if out.status.success() {
        Ok(Some((mac, "ICMP 应答")))
    } else if !mac.is_empty() {
        Ok(Some((mac, "邻居缓存")))
    } else if !out.stderr.is_empty() {
        Err(String::from_utf8_lossy(&out.stderr).trim().into())
    } else {
        Ok(None)
    }
}
#[tauri::command]
pub async fn scan_batch(ip: Ipv4Addr, cidr: String, first: u32) -> Result<Vec<Found>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let nic = adapter(ip)?;
        let range = plan(&nic, &cidr)?;
        if first < range.first || first > range.last {
            return Err("扫描位置超出范围".into());
        }
        let last = range.last.min(first.saturating_add(15));
        std::thread::scope(|scope| {
            let jobs = (first..=last)
                .map(|n| {
                    let nic = &nic;
                    scope.spawn(move || {
                        let target = Ipv4Addr::from(n);
                        let hit = if target == nic.ip {
                            Some((String::new(), "本机地址"))
                        } else {
                            discover(nic, target)?
                        };
                        Ok::<_, String>(hit.map(|(mac, evidence)| Found {
                            ip: target,
                            mac,
                            evidence,
                            at: chrono::Local::now().timestamp_millis(),
                        }))
                    })
                })
                .collect::<Vec<_>>();
            let mut hits = Vec::new();
            for job in jobs {
                if let Some(hit) = job.join().map_err(|_| "扫描线程异常")?? {
                    hits.push(hit)
                }
            }
            Ok(hits)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn respects_selected_interface_and_point_to_point() {
        let a = Adapter {
            name: "test".into(),
            ip: "192.168.2.4".parse().unwrap(),
            cidr: "192.168.2.0/24".into(),
        };
        let r = plan(&a, &a.cidr).unwrap();
        assert_eq!(r.last - r.first + 1, 254);
        assert!(plan(&a, "192.168.2.0/23").is_err());
        assert!(plan(&a, "192.168.3.4/32").is_err());
        let r = plan(&a, "192.168.2.4/31").unwrap();
        assert_eq!(r.last - r.first, 1);
        let r = plan(&a, "192.168.2.4/32").unwrap();
        assert_eq!(r.last, r.first);
    }
}
