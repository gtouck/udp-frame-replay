use super::{history::Shared, Packet, Snapshot};
use chrono::{Local, TimeZone};
use parking_lot::Mutex;
use std::{
    fs::OpenOptions,
    io::{BufWriter, Write},
    path::PathBuf,
    sync::{
        mpsc::{self, SyncSender},
        Arc,
    },
    thread::{self, JoinHandle},
};

pub(super) struct Recording {
    sender: Option<SyncSender<(Packet, bool)>>,
    worker: Option<JoinHandle<()>>,
}
impl Recording {
    pub fn open(
        path: Option<String>,
        state: Arc<Mutex<Snapshot>>,
        history: Shared,
    ) -> Result<Self, String> {
        let log = path.as_ref().map(PathBuf::from);
        let mut out = log
            .as_ref()
            .map(|p| OpenOptions::new().append(true).create(true).open(p))
            .transpose()
            .map_err(|e| format!("无法打开日志：{e}"))?
            .map(|f| BufWriter::with_capacity(256 * 1024, f));
        let mut end = match &out {
            Some(w) => w.get_ref().metadata().map_err(|e| e.to_string())?.len(),
            None => 0,
        };
        let (sender, rx) = mpsc::sync_channel::<(Packet, bool)>(64);
        let shared = state.clone();
        let worker = thread::Builder::new()
            .name("udp-history".into())
            .spawn(move || {
                let result = (|| -> Result<(), String> {
                    let mut line = Vec::new();
                    while let Ok(first) = rx.recv() {
                        let mut visible = Vec::new();
                        let mut logged = 0;
                        for (p, preview) in std::iter::once(first).chain(rx.try_iter().take(63)) {
                            let mut pos = 0;
                            if let Some(w) = out.as_mut() {
                                line.clear();
                                let time = Local
                                    .timestamp_millis_opt(p.at as i64)
                                    .single()
                                    .ok_or("接收时间无效")?;
                                write!(
                                    line,
                                    "[{}]\t{}\t{}\t{}\t",
                                    time.format("%Y-%m-%d %H:%M:%S%.3f"),
                                    p.id,
                                    p.source,
                                    p.length
                                )
                                .map_err(|e| e.to_string())?;
                                pos = end + line.len() as u64;
                                const HEX: &[u8] = b"0123456789ABCDEF";
                                for &b in p.payload.iter() {
                                    line.extend_from_slice(&[
                                        HEX[(b >> 4) as usize],
                                        HEX[(b & 15) as usize],
                                    ]);
                                }
                                line.push(b'\n');
                                w.write_all(&line).map_err(|e| e.to_string())?;
                                end += line.len() as u64;
                                logged += 1;
                            }
                            if preview {
                                visible.push((p, pos))
                            }
                        }
                        if let Some(w) = out.as_mut() {
                            w.flush().map_err(|e| e.to_string())?;
                            shared.lock().logged += logged;
                        }
                        for (p, pos) in visible {
                            if let Err(e) = history.lock().insert(&p, log.as_ref(), pos) {
                                let mut s = shared.lock();
                                s.preview_enabled = false;
                                s.error = Some(format!("预览写入失败：{e}"));
                                break;
                            }
                        }
                    }
                    Ok(())
                })();
                let mut s = shared.lock();
                s.recording = false;
                if let Err(e) = result {
                    s.log_error = Some(format!("日志写入失败：{e}"));
                }
            })
            .map_err(|e| e.to_string())?;
        let mut s = state.lock();
        s.recording = path.is_some();
        if let Some(p) = path {
            s.log_path = Some(p);
            s.logged = 0;
            s.log_error = None;
        }
        Ok(Self {
            sender: Some(sender),
            worker: Some(worker),
        })
    }
    pub fn send(&self, p: Packet, preview: bool) -> bool {
        self.sender.as_ref().unwrap().send((p, preview)).is_ok()
    }
}
impl Drop for Recording {
    fn drop(&mut self) {
        self.sender.take();
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
