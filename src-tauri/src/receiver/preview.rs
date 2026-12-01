use super::{
    history::{Entry, Shared},
    Packet, Snapshot,
};
use parking_lot::Mutex;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const MAX_PACKETS: usize = 8192;
const MAX_BYTES: usize = 16 * 1024 * 1024;

pub(super) struct Preview {
    sender: Option<SyncSender<Entry>>,
    bytes: Arc<AtomicUsize>,
    state: Arc<Mutex<Snapshot>>,
    worker: Option<JoinHandle<()>>,
}

impl Preview {
    pub fn open(history: Shared, state: Arc<Mutex<Snapshot>>) -> Result<Arc<Self>, String> {
        let (sender, rx) = mpsc::sync_channel::<Entry>(MAX_PACKETS);
        let bytes = Arc::new(AtomicUsize::new(0));
        let queued = bytes.clone();
        let stats = state.clone();
        let worker = thread::Builder::new()
            .name("packet-preview".into())
            .spawn(move || {
                let mut batch = Vec::with_capacity(256);
                while let Ok(first) = rx.recv() {
                    let mut size = first.packet.payload.len();
                    batch.push(first);
                    let deadline = Instant::now() + Duration::from_millis(4);
                    while batch.len() < 256 && size < 1024 * 1024 {
                        let Ok(entry) =
                            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                        else {
                            break;
                        };
                        size += entry.packet.payload.len();
                        batch.push(entry);
                    }
                    let result = history.lock().insert_batch(&batch);
                    queued.fetch_sub(size, Ordering::Relaxed);
                    if let Err(e) = result {
                        let mut s = stats.lock();
                        s.preview_enabled = false;
                        s.error = Some(format!("预览写入失败：{e}"));
                    }
                    batch.clear();
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(Self {
            sender: Some(sender),
            bytes,
            state,
            worker: Some(worker),
        }))
    }

    pub fn offer(&self, packet: Packet, log: Option<Arc<PathBuf>>, pos: u64) {
        let size = packet.payload.len();
        let before = self.bytes.fetch_add(size, Ordering::Relaxed);
        if before + size <= MAX_BYTES
            && self
                .sender
                .as_ref()
                .unwrap()
                .try_send(Entry { packet, log, pos })
                .is_ok()
        {
            return;
        }
        self.bytes.fetch_sub(size, Ordering::Relaxed);
        self.state.lock().preview_skipped += 1;
    }
}

impl Drop for Preview {
    fn drop(&mut self) {
        self.sender.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
