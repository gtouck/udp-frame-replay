//! 双向会话档案。独立文件头、逐行 JSON 和结束标记用于识别版本和未完整关闭的文件。
use chrono::{DateTime, SecondsFormat, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    sync::{
        mpsc::{self, Sender},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const HEADER: &[u8] = b"UDP-FRAME-REPLAY SESSION 1\n";
const MAX_PAYLOAD: usize = 1024 * 1024;
const MAX_METADATA: usize = 8192;
const MAX_LINE: usize = MAX_PAYLOAD * 2 + MAX_METADATA * 6 + 1024;
// 按基准 820 条/秒、每条 1400 字节计算，任一预算都可覆盖至少 9 秒。
const MAX_PENDING_EVENTS: usize = 8192;
const MAX_PENDING_BYTES: usize = 16 * 1024 * 1024;
const BUFFER_BYTES: usize = 256 * 1024;
const BATCH_EVENTS: usize = 512;
const BATCH_BYTES: usize = 1024 * 1024;
const BATCH_TIME: Duration = Duration::from_millis(100);

#[derive(Default)]
pub struct Archive {
    active: Option<Writer>,
    failure: Option<String>,
}

struct Writer {
    tx: Sender<Event>,
    thread: JoinHandle<()>,
    status: Arc<Mutex<Status>>,
    sequence: u64,
}

#[derive(Default)]
struct Status {
    failure: Option<String>,
    missed: u64,
    first_missed: Option<u64>,
    pending_events: usize,
    pending_bytes: usize,
    synced: u64,
}

impl Status {
    fn miss(&mut self, id: u64) {
        self.first_missed.get_or_insert(id);
        self.missed += 1;
    }

    fn error(&self) -> Option<String> {
        let gap = self
            .first_missed
            .map(|id| format!("档案已遗漏 {} 条记录，首次遗漏 #{id}", self.missed));
        match (&self.failure, gap) {
            (Some(failure), gap) => Some(format!(
                "{failure}，最后确认同步 #{}，{} 条已接收记录未确认{}",
                self.synced,
                self.pending_events,
                gap.map(|g| format!("，{g}")).unwrap_or_default()
            )),
            (None, Some(gap)) => Some(format!("{gap}，最后确认同步 #{}", self.synced)),
            (None, None) => None,
        }
    }
}

struct Event {
    budget_bytes: usize,
    id: u64,
    at: i64,
    local: String,
    peer: String,
    connection: Option<u64>,
    kind: String,
    data: Vec<u8>,
    note: String,
}

#[derive(Serialize, Deserialize)]
pub struct Entry {
    id: u64,
    time: String,
    local: String,
    peer: String,
    connection: Option<u64>,
    kind: String,
    hex: String,
    note: String,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Line {
    Event(Entry),
    End { missed: u64 },
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn write_line(file: &mut impl Write, line: Line) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(&line)?;
    bytes.push(b'\n');
    file.write_all(&bytes)
}

fn write_event(file: &mut impl Write, event: Event) -> io::Result<()> {
    let time = DateTime::<Utc>::from_timestamp_millis(event.at)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "档案时间超出范围"))?;
    let mut hex = String::with_capacity(event.data.len() * 2);
    const DIGITS: &[u8] = b"0123456789ABCDEF";
    for byte in event.data {
        hex.push(DIGITS[(byte >> 4) as usize] as char);
        hex.push(DIGITS[(byte & 15) as usize] as char);
    }
    write_line(
        file,
        Line::Event(Entry {
            id: event.id,
            time: time.to_rfc3339_opts(SecondsFormat::Millis, true),
            local: event.local,
            peer: event.peer,
            connection: event.connection,
            kind: event.kind,
            hex,
            note: event.note,
        }),
    )
}

// pending 包含通道及当前写入批次，只有整批刷盘并同步后才归还预算。
fn drain<W: Write>(
    target: W,
    rx: mpsc::Receiver<Event>,
    status: &Mutex<Status>,
    mut sync: impl FnMut(&W, bool) -> io::Result<()>,
) -> io::Result<()> {
    let mut file = BufWriter::with_capacity(BUFFER_BYTES, target);
    while let Ok(mut event) = rx.recv() {
        let deadline = Instant::now() + BATCH_TIME;
        let mut count = 0;
        let mut bytes = 0;
        let last = loop {
            count += 1;
            bytes += event.budget_bytes;
            let id = event.id;
            write_event(&mut file, event)?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if count >= BATCH_EVENTS || bytes >= BATCH_BYTES || remaining.is_zero() {
                break id;
            }
            match rx.recv_timeout(remaining) {
                Ok(next) => event = next,
                Err(_) => break id,
            }
        };
        file.flush()?;
        sync(file.get_ref(), false)?;
        let mut state = status.lock();
        state.synced = last;
        state.pending_events -= count;
        state.pending_bytes -= bytes;
    }
    let missed = status.lock().missed;
    write_line(&mut file, Line::End { missed })?;
    file.flush()?;
    sync(file.get_ref(), true)
}

fn start_writer(
    run: impl FnOnce(mpsc::Receiver<Event>, &Mutex<Status>) -> io::Result<()> + Send + 'static,
) -> io::Result<Writer> {
    let (tx, rx) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let shared = Arc::clone(&status);
    let thread = thread::Builder::new()
        .name("session-archive".into())
        .spawn(move || {
            if let Err(e) = run(rx, &shared) {
                shared.lock().failure = Some(format!("档案写入或同步失败：{e}"));
            }
        })?;
    Ok(Writer {
        tx,
        thread,
        status,
        sequence: 0,
    })
}

impl Archive {
    pub fn start(&mut self, path: String) -> Result<(), String> {
        if self.active.is_some() {
            return Err("请先停止当前档案".into());
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .map_err(|e| format!("无法新建档案，请选择未使用的文件名：{e}"))?;
        file.write_all(HEADER).map_err(err)?;
        self.active = Some(
            start_writer(move |rx, status| {
                drain(file, rx, status, |file, closing| {
                    if closing {
                        file.sync_all()
                    } else {
                        file.sync_data()
                    }
                })
            })
            .map_err(err)?,
        );
        self.failure = None;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record(
        &mut self,
        at: i64,
        local: &str,
        peer: &str,
        connection: Option<u64>,
        kind: &str,
        data: &[u8],
        note: &str,
    ) {
        let Some(w) = &mut self.active else { return };
        w.sequence += 1;
        let metadata = local.len() + peer.len() + kind.len() + note.len();
        let bytes = std::mem::size_of::<Event>() + metadata + data.len();
        let mut status = w.status.lock();
        if status.failure.is_some()
            || data.len() > MAX_PAYLOAD
            || metadata > MAX_METADATA
            || status.pending_events >= MAX_PENDING_EVENTS
            || bytes > MAX_PENDING_BYTES - status.pending_bytes
        {
            status.miss(w.sequence);
            return;
        }
        status.pending_events += 1;
        status.pending_bytes += bytes;
        drop(status);
        let result = w.tx.send(Event {
            budget_bytes: bytes,
            id: w.sequence,
            at,
            local: local.into(),
            peer: peer.into(),
            connection,
            kind: kind.into(),
            data: data.to_vec(),
            note: note.into(),
        });
        if result.is_err() {
            let mut status = w.status.lock();
            status.pending_events -= 1;
            status.pending_bytes -= bytes;
            status.miss(w.sequence);
            status
                .failure
                .get_or_insert_with(|| "档案写入线程已退出".into());
        }
    }

    pub fn error(&self) -> Option<String> {
        let Some(w) = &self.active else {
            return self.failure.clone();
        };
        w.status.lock().error()
    }

    pub fn stop(&mut self) -> Result<(), String> {
        if let Some(w) = self.active.take() {
            drop(w.tx);
            let joined = w.thread.join();
            let mut status = w.status.lock();
            if joined.is_err() {
                status.failure = Some("档案写入线程意外退出".into());
            }
            self.failure = status.error();
        }
        self.failure.clone().map_or(Ok(()), Err)
    }
}

impl Drop for Archive {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[derive(Serialize)]
pub struct ArchivePage {
    rows: Vec<Entry>,
    next: Option<u64>,
    warning: Option<String>,
}

fn read_page(
    path: &str,
    offset: u64,
    kind: &str,
    peer: &str,
    connection: Option<u64>,
) -> Result<ArchivePage, String> {
    if !std::fs::metadata(path).map_err(err)?.is_file() {
        return Err("请选择普通档案文件".into());
    }
    let file = File::open(path).map_err(err)?;
    let length = file.metadata().map_err(err)?.len();
    let mut reader = BufReader::new(file);
    let mut header = [0; HEADER.len()];
    if reader.read_exact(&mut header).is_err() || header != HEADER {
        return Err("无法识别会话档案版本；接收日志请在日志分析中打开".into());
    }
    let mut position = HEADER.len() as u64;
    if offset != 0 {
        if offset < position || offset >= length {
            return Err("档案分页位置无效".into());
        }
        reader.seek(SeekFrom::Start(offset - 1)).map_err(err)?;
        let mut boundary = [0];
        reader.read_exact(&mut boundary).map_err(err)?;
        if boundary[0] != b'\n' {
            return Err("档案分页位置不在记录边界".into());
        }
        position = offset;
    }
    let start = position;
    let mut page = ArchivePage {
        rows: vec![],
        next: None,
        warning: None,
    };
    let mut bytes = Vec::new();
    while page.rows.len() < 48 && position - start < 2 * 1024 * 1024 {
        bytes.clear();
        let count = (&mut reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut bytes)
            .map_err(err)?;
        if count == 0 {
            page.warning = Some("档案缺少结束标记，可能仍在记录或写入曾中断".into());
            return Ok(page);
        }
        if count > MAX_LINE || bytes.last() != Some(&b'\n') {
            page.warning = Some(format!("位置 {position} 的记录过大或不完整"));
            return Ok(page);
        }
        let record = serde_json::from_slice::<Line>(&bytes);
        position += count as u64;
        match record {
            Ok(Line::Event(e))
                if e.hex.len() <= MAX_PAYLOAD * 2
                    && e.hex.len() % 2 == 0
                    && e.hex.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                if (kind.is_empty()
                    || kind == e.kind
                    || (kind == "event" && e.kind != "RX" && e.kind != "TX"))
                    && e.peer.contains(peer)
                    && connection.map_or(true, |c| e.connection == Some(c))
                {
                    page.rows.push(e);
                }
            }
            Ok(Line::End { missed }) => {
                if position != length {
                    page.warning = Some("结束标记后存在额外数据".into());
                } else if missed > 0 {
                    page.warning = Some(format!("记录期间遗漏 {missed} 条"));
                }
                return Ok(page);
            }
            _ => {
                page.warning = Some(format!("位置 {} 的档案记录损坏", position - count as u64));
                return Ok(page);
            }
        }
    }
    if position == length {
        page.warning = Some("档案缺少结束标记".into());
    } else {
        page.next = Some(position);
    }
    Ok(page)
}

#[tauri::command]
pub async fn debug_archive_page(
    path: String,
    offset: u64,
    kind: String,
    peer: String,
    connection: Option<u64>,
) -> Result<ArchivePage, String> {
    tauri::async_runtime::spawn_blocking(move || read_page(&path, offset, &kind, &peer, connection))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Temp(String);
    impl Temp {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let name = format!(
                "debug-session-{}-{}-{}.archive",
                std::process::id(),
                Utc::now().timestamp_nanos_opt().unwrap(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            Self(std::env::temp_dir().join(name).to_str().unwrap().into())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn session_round_trip_preserves_bytes_time_and_connection_events() {
        let path = Temp::new();
        let mut archive = Archive::default();
        archive.start(path.0.clone()).unwrap();
        let bytes = (0..=255).collect::<Vec<u8>>().repeat(256);
        for (kind, data, note) in [
            ("TX", bytes.as_slice(), ""),
            ("RX", &[0, 255, 128][..], ""),
            ("SYS", &[][..], "断开\n连接"),
        ] {
            archive.record(123, "local", "peer", Some(7), kind, data, note);
        }
        archive.stop().unwrap();
        let page = read_page(&path.0, 0, "", "", None).unwrap();
        assert!(page.next.is_none() && page.warning.is_none());
        assert_eq!(page.rows.len(), 3);
        let tx = &page.rows[0];
        assert_eq!(tx.time, "1970-01-01T00:00:00.123Z");
        assert_eq!(
            (tx.local.as_str(), tx.peer.as_str(), tx.connection),
            ("local", "peer", Some(7))
        );
        let restored: Vec<_> = tx
            .hex
            .as_bytes()
            .chunks_exact(2)
            .map(|b| u8::from_str_radix(std::str::from_utf8(b).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(restored, bytes);
        assert_eq!(page.rows[1].hex, "00FF80");
        assert_eq!(page.rows[2].note, "断开\n连接");
        let events = read_page(&path.0, 0, "event", "pee", Some(7)).unwrap();
        assert_eq!(events.rows.len(), 1);
        assert_eq!(events.rows[0].id, 3);
        assert!(read_page(&path.0, 0, "RX", "", Some(8))
            .unwrap()
            .rows
            .is_empty());
    }

    #[test]
    fn existing_legacy_file_is_preserved_and_rejected() {
        let path = Temp::new();
        let old = b"[12:30:00.000]\t1\tpeer\t1\tFF\n";
        std::fs::write(&path.0, old).unwrap();
        assert!(Archive::default().start(path.0.clone()).is_err());
        assert_eq!(std::fs::read(&path.0).unwrap(), old);
        assert!(read_page(&path.0, 0, "", "", None).is_err());
    }

    fn paused_archive(path: &Temp) -> (Archive, mpsc::Sender<()>) {
        let mut file = File::create(&path.0).unwrap();
        file.write_all(HEADER).unwrap();
        let (gate, wait) = mpsc::channel();
        let writer = start_writer(move |rx, status| {
            wait.recv().unwrap();
            drain(file, rx, status, |file, _| file.sync_all())
        })
        .unwrap();
        (
            Archive {
                active: Some(writer),
                failure: None,
            },
            gate,
        )
    }

    #[test]
    fn paused_writer_preserves_each_id_and_payload_across_pages() {
        let path = Temp::new();
        let (mut archive, gate) = paused_archive(&path);
        let total = 3 * 820_u64;
        let payload = |id: u64| id.to_be_bytes().repeat(175);
        for id in 1..=total {
            archive.record(0, "local", "peer", None, "RX", &payload(id), "");
        }
        gate.send(()).unwrap();
        archive.stop().unwrap();
        let mut offset = 0;
        let mut expected = 1;
        loop {
            let page = read_page(&path.0, offset, "", "", None).unwrap();
            assert!(page.warning.is_none());
            for row in page.rows {
                assert_eq!(row.id, expected);
                assert_eq!(row.hex, format!("{expected:016X}").repeat(175));
                expected += 1;
            }
            match page.next {
                Some(next) => offset = next,
                None => break,
            }
        }
        assert_eq!(expected, total + 1);
    }

    #[test]
    fn event_and_byte_limits_report_gaps_live_on_stop_and_after_reopen() {
        for size in [0, MAX_PAYLOAD] {
            let path = Temp::new();
            let (mut archive, gate) = paused_archive(&path);
            let data = vec![0; size];
            let capacity = MAX_PENDING_EVENTS
                .min(MAX_PENDING_BYTES / (std::mem::size_of::<Event>() + 2 + size));
            for _ in 0..capacity + 2 {
                archive.record(0, "", "", None, "RX", &data, "");
            }
            let live = archive.error();
            gate.send(()).unwrap();
            let stopped = archive.stop().unwrap_err();
            let gap = format!("遗漏 2 条记录，首次遗漏 #{}", capacity + 1);
            assert!(live.unwrap().contains(&format!("{gap}，最后确认同步 #0")));
            assert!(stopped.contains(&format!("{gap}，最后确认同步 #{capacity}")));
            let mut offset = 0;
            let mut written = 0;
            loop {
                let page = read_page(&path.0, offset, "", "", None).unwrap();
                written += page.rows.len();
                if let Some(next) = page.next {
                    offset = next;
                } else {
                    assert!(page.warning.unwrap().contains("遗漏 2"));
                    break;
                }
            }
            assert_eq!(written, capacity);
        }
    }

    #[test]
    fn failed_write_flush_or_sync_keeps_previous_confirmed_position() {
        struct Faulty {
            stage: &'static str,
            flushes: usize,
        }
        impl Write for Faulty {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                if self.stage == "write" && self.flushes == 1 {
                    return Err(io::Error::other("write"));
                }
                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                self.flushes += 1;
                if self.stage == "flush" && self.flushes == 2 {
                    return Err(io::Error::other("flush"));
                }
                Ok(())
            }
        }
        for stage in ["write", "flush", "sync"] {
            let writer = start_writer(move |rx, status| {
                drain(Faulty { stage, flushes: 0 }, rx, status, |file, _| {
                    if file.stage == "sync" && file.flushes == 2 {
                        Err(io::Error::other("sync"))
                    } else {
                        Ok(())
                    }
                })
            })
            .unwrap();
            let mut archive = Archive {
                active: Some(writer),
                failure: None,
            };
            archive.record(0, "", "", None, "RX", &vec![0; MAX_PAYLOAD], "");
            archive.record(0, "", "", None, "RX", &[1, 2], "");
            let error = archive.stop().unwrap_err();
            assert!(error.contains(stage));
            assert!(error.contains("最后确认同步 #1，1 条已接收记录未确认"));
            assert_eq!(archive.error().unwrap(), error);
        }
    }

    #[test]
    fn bounded_pages_reject_invalid_offsets_and_warn_on_truncation() {
        let path = Temp::new();
        let mut file = File::create(&path.0).unwrap();
        file.write_all(HEADER).unwrap();
        for id in 1..=50 {
            write_line(
                &mut file,
                Line::Event(Entry {
                    id,
                    time: "2026-01-01T00:00:00.000Z".into(),
                    local: "".into(),
                    peer: "".into(),
                    connection: None,
                    kind: "SYS".into(),
                    hex: "".into(),
                    note: "事件".into(),
                }),
            )
            .unwrap();
        }
        file.write_all(b"{").unwrap();
        drop(file);
        let first = read_page(&path.0, 0, "", "", None).unwrap();
        assert_eq!(first.rows.len(), 48);
        let next = first.next.unwrap();
        assert!(read_page(&path.0, next + 1, "", "", None).is_err());
        let second = read_page(&path.0, next, "", "", None).unwrap();
        assert_eq!(second.rows[0].id, 49);
        assert_eq!(second.rows.len(), 2);
        assert!(second.warning.unwrap().contains("不完整"));
    }
}
