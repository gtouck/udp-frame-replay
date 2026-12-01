use super::{preview::Preview, Packet, Snapshot};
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
    pub preview: Arc<Preview>,
    sender: Option<SyncSender<(Packet, bool)>>,
    worker: Option<JoinHandle<()>>,
}
impl Recording {
    pub fn open(
        path: Option<String>,
        state: Arc<Mutex<Snapshot>>,
        preview: Arc<Preview>,
    ) -> Result<Self, String> {
        let Some(filename) = path else {
            state.lock().recording = false;
            return Ok(Self {
                sender: None,
                worker: None,
                preview,
            });
        };
        let log = Arc::new(PathBuf::from(&filename));
        let index = preview.clone();
        let file = OpenOptions::new()
            .append(true)
            .create(true)
            .open(log.as_ref())
            .map_err(|e| format!("无法打开日志：{e}"))?;
        let mut end = file.metadata().map_err(|e| e.to_string())?.len();
        let mut w = BufWriter::with_capacity(256 * 1024, file);
        let (sender, rx) = mpsc::sync_channel::<(Packet, bool)>(64);
        let shared = state.clone();
        let worker = thread::Builder::new()
            .name("packet-recording".into())
            .spawn(move || {
                let result = (|| -> Result<(), String> {
                    let mut line = Vec::new();
                    let mut visible = Vec::new();
                    while let Ok(first) = rx.recv() {
                        let mut logged = 0;
                        for (p, preview) in std::iter::once(first).chain(rx.try_iter().take(63)) {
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
                            let pos = end + line.len() as u64;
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
                            if preview {
                                visible.push((p, pos))
                            }
                        }
                        w.flush().map_err(|e| e.to_string())?;
                        shared.lock().logged += logged;
                        for (p, pos) in visible.drain(..) {
                            index.offer(p, Some(log.clone()), pos);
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
        s.recording = true;
        s.log_path = Some(filename);
        s.logged = 0;
        s.log_error = None;
        Ok(Self {
            preview,
            sender: Some(sender),
            worker: Some(worker),
        })
    }
    pub fn send(&self, p: Packet, preview: bool) -> bool {
        if let Some(log) = &self.sender {
            return log.send((p, preview)).is_ok();
        }
        if preview {
            self.preview.offer(p, None, 0);
        }
        true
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
