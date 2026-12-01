//! 每段使用独立的磁盘索引。临时段保存原始载荷，录制段只保存日志中的 HEX 偏移。
use super::Packet;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use std::{
    collections::VecDeque,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

type Result<T> = std::result::Result<T, String>;
static SERIAL: AtomicU64 = AtomicU64::new(0);
const TEMP_LIMIT: usize = 64 * 1024 * 1024;
const SEGMENT_PAGES: usize = 1024;

pub(super) struct Entry {
    pub packet: Packet,
    pub log: Option<Arc<PathBuf>>,
    pub pos: u64,
}

struct Segment {
    db: PathBuf,
    log: Option<PathBuf>,
}
impl Drop for Segment {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.db);
    }
}
#[derive(Default)]
pub(super) struct History {
    writer: Option<Connection>,
    segments: VecDeque<Arc<Segment>>,
    temp_size: usize,
    current_size: usize,
}
pub(super) type Shared = Arc<Mutex<History>>;
impl History {
    fn rotate(&mut self, log: Option<&PathBuf>) -> Result<()> {
        self.writer.take();
        let db = std::env::temp_dir().join(format!(
            "udp-preview-{}-{}-{}.db",
            std::process::id(),
            chrono::Utc::now().timestamp_micros(),
            SERIAL.fetch_add(1, Ordering::Relaxed)
        ));
        let segment = Arc::new(Segment {
            db,
            log: log.cloned(),
        });
        let conn = Connection::open(&segment.db).map_err(err)?;
        conn.execute_batch("PRAGMA page_size=4096; PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF;
        CREATE TABLE packet (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, length INTEGER NOT NULL, pos INTEGER NOT NULL, data BLOB, overflow INTEGER);
        CREATE INDEX by_source ON packet(source,id);").map_err(err)?;
        self.segments.push_back(segment);
        self.writer = Some(conn);
        self.current_size = 0;
        Ok(())
    }
    pub fn insert_batch(&mut self, entries: &[Entry]) -> Result<()> {
        for group in entries.chunk_by(|a, b| a.log == b.log) {
            let log = group[0].log.as_deref();
            if self.segments.back().map_or(true, |s| s.log.as_ref() != log)
                || (log.is_none() && self.current_size >= SEGMENT_PAGES * 4096)
            {
                self.rotate(log)?;
            }
            let conn = self.writer.as_mut().unwrap();
            let tx = conn.transaction().map_err(err)?;
            {
                let mut stmt = tx
                    .prepare_cached("INSERT INTO packet VALUES(?,?,?,?,?,?,?)")
                    .map_err(err)?;
                for entry in group {
                    let p = &entry.packet;
                    let payload = log.is_none().then_some(p.payload.as_ref());
                    stmt.execute(params![
                        p.id,
                        p.at,
                        p.source.to_string(),
                        p.length,
                        entry.pos,
                        payload,
                        p.overflow
                    ])
                    .map_err(err)?;
                }
            }
            tx.commit().map_err(err)?;
            if log.is_none() {
                let pages: usize = conn
                    .query_row("PRAGMA page_count", [], |r| r.get(0))
                    .map_err(err)?;
                let size = pages * 4096;
                self.temp_size += size - self.current_size;
                self.current_size = size;
                while self.temp_size > TEMP_LIMIT {
                    let i = self.segments.iter().position(|s| s.log.is_none()).unwrap();
                    let old = self.segments.remove(i).unwrap();
                    self.temp_size -= old.db.metadata().map_err(err)?.len() as usize;
                }
            }
        }
        Ok(())
    }
    pub fn view(&self) -> View {
        View(self.segments.iter().cloned().collect())
    }
}
pub(super) struct View(Vec<Arc<Segment>>);
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
#[derive(Serialize)]
pub struct Row {
    pub id: u64,
    pub(super) at: u64,
    source: String,
    length: usize,
    bytes: Vec<u8>,
}
#[derive(Serialize)]
pub struct Page {
    pub(super) total: usize,
    start: usize,
    pub(super) rows: Vec<Row>,
}
#[derive(Serialize)]
pub struct Hit {
    index: usize,
    id: u64,
    offset: usize,
}
fn read_db(s: &Segment) -> Result<Connection> {
    Connection::open_with_flags(&s.db, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)
}
fn filter(source: Option<&str>) -> &'static str {
    if source == Some("其他来源（超过 256 个）") {
        "overflow=1"
    } else if source.is_some() {
        "source=:source"
    } else {
        "1"
    }
}
fn bind(stmt: &mut rusqlite::Statement, source: Option<&str>) -> Result<()> {
    if let Some(s) = source {
        if let Some(i) = stmt.parameter_index(":source").map_err(err)? {
            stmt.raw_bind_parameter(i, s).map_err(err)?;
        }
    }
    Ok(())
}
fn slice(
    file: &mut Option<File>,
    pos: u64,
    data: Option<Vec<u8>>,
    start: usize,
    len: usize,
) -> Result<Vec<u8>> {
    if len == 0 {
        return Ok(vec![]);
    }
    if let Some(data) = data {
        return Ok(data);
    }
    let file = file.as_mut().ok_or("预览文件不可用")?;
    file.seek(SeekFrom::Start(pos + 2 * start as u64))
        .map_err(err)?;
    let mut hex = vec![0; 2 * len];
    file.read_exact(&mut hex).map_err(err)?;
    hex.chunks_exact(2)
        .map(|b| {
            std::str::from_utf8(b)
                .map_err(err)
                .and_then(|h| u8::from_str_radix(h, 16).map_err(err))
        })
        .collect()
}
impl View {
    fn counts(&self, source: Option<&str>) -> Result<Vec<usize>> {
        self.0
            .iter()
            .map(|s| {
                let db = read_db(s)?;
                let mut stmt = db
                    .prepare(&format!(
                        "SELECT count(*) FROM packet WHERE {}",
                        filter(source)
                    ))
                    .map_err(err)?;
                bind(&mut stmt, source)?;
                let value = stmt
                    .raw_query()
                    .next()
                    .map_err(err)?
                    .unwrap()
                    .get(0)
                    .map_err(err)?;
                Ok(value)
            })
            .collect()
    }
    pub fn page(
        &self,
        source: Option<&str>,
        start: i64,
        count: usize,
        byte_start: usize,
        byte_count: usize,
    ) -> Result<Page> {
        let counts = self.counts(source)?;
        let total = counts.iter().sum::<usize>();
        let start = if start < 0 {
            total.saturating_sub(count)
        } else {
            (start as usize).min(total)
        };
        let mut page = Page {
            total,
            start,
            rows: vec![],
        };
        let mut skip = start;
        for (s, n) in self.0.iter().zip(counts) {
            if skip >= n {
                skip -= n;
                continue;
            }
            let take = (count - page.rows.len()).min(n - skip);
            let db = read_db(s)?;
            let mut file = s.log.as_ref().map(File::open).transpose().map_err(err)?;
            let mut stmt=db.prepare(&format!("SELECT id,at,source,length,pos,substr(data,{},{}) FROM packet WHERE {} ORDER BY id LIMIT {} OFFSET {}",byte_start+1,byte_count,filter(source),take,skip)).map_err(err)?;
            bind(&mut stmt, source)?;
            let mut rows = stmt.raw_query();
            while let Some(r) = rows.next().map_err(err)? {
                let length = r.get::<_, usize>(3).map_err(err)?;
                page.rows.push(Row {
                    id: r.get(0).map_err(err)?,
                    at: r.get(1).map_err(err)?,
                    source: r.get(2).map_err(err)?,
                    length,
                    bytes: slice(
                        &mut file,
                        r.get(4).map_err(err)?,
                        r.get(5).map_err(err)?,
                        byte_start,
                        byte_count.min(length.saturating_sub(byte_start)),
                    )?,
                });
            }
            skip = 0;
            if page.rows.len() == count {
                break;
            }
        }
        Ok(page)
    }
    pub fn packet(&self, id: u64) -> Result<Vec<u8>> {
        for s in self.0.iter().rev() {
            let db = read_db(s)?;
            let mut stmt = db
                .prepare("SELECT length,pos,data FROM packet WHERE id=?")
                .map_err(err)?;
            let mut rows = stmt.query([id]).map_err(err)?;
            if let Some(r) = rows.next().map_err(err)? {
                let mut f = s.log.as_ref().map(File::open).transpose().map_err(err)?;
                return slice(
                    &mut f,
                    r.get(1).map_err(err)?,
                    r.get(2).map_err(err)?,
                    0,
                    r.get(0).map_err(err)?,
                );
            }
        }
        Err("该数据包已超出可回看的范围".into())
    }
    pub fn find(
        &self,
        source: Option<&str>,
        id: Option<u64>,
        needle: &[u8],
        from: u64,
        prev: bool,
    ) -> Result<Option<Hit>> {
        let mut segments = self.0.iter().collect::<Vec<_>>();
        if prev {
            segments.reverse()
        }
        for s in segments {
            let db = read_db(s)?;
            let upper: i64 = db
                .query_row("SELECT coalesce(max(id),0) FROM packet", [], |r| r.get(0))
                .map_err(err)?;
            let condition = if let Some(id) = id {
                format!("id={id}")
            } else if prev {
                format!("id<{from}")
            } else {
                format!("id>{from} AND id<={upper}")
            };
            let order = if prev { "DESC" } else { "ASC" };
            let mut f = s.log.as_ref().map(File::open).transpose().map_err(err)?;
            // 分批释放读取事务，后台接收可在搜索期间继续追加。
            let mut cursor = if prev { i64::MAX } else { 0 };
            loop {
                let op = if prev { "<=" } else { ">=" };
                let mut stmt=db.prepare(&format!("SELECT id,length,pos,data FROM packet WHERE {} AND {condition} AND id{op}{cursor} ORDER BY id {order} LIMIT 128",filter(source))).map_err(err)?;
                bind(&mut stmt, source)?;
                let mut rows = stmt.raw_query();
                let mut last = None;
                while let Some(r) = rows.next().map_err(err)? {
                    let rid = r.get::<_, u64>(0).map_err(err)?;
                    last = Some(rid);
                    let offset = if id.is_some() {
                        Some(0)
                    } else {
                        memchr::memmem::find(
                            &slice(
                                &mut f,
                                r.get(2).map_err(err)?,
                                r.get(3).map_err(err)?,
                                0,
                                r.get(1).map_err(err)?,
                            )?,
                            needle,
                        )
                    };
                    if let Some(offset) = offset {
                        // 先释放扫描游标，再用独立连接计算行号，避免与等待提交的写事务互锁。
                        drop(rows);
                        drop(stmt);
                        let mut index = 0;
                        for seg in &self.0 {
                            let db = read_db(seg)?;
                            let mut q = db
                                .prepare(&format!(
                                    "SELECT count(*) FROM packet WHERE {} AND id<{rid}",
                                    filter(source)
                                ))
                                .map_err(err)?;
                            bind(&mut q, source)?;
                            index += q
                                .raw_query()
                                .next()
                                .map_err(err)?
                                .unwrap()
                                .get::<_, usize>(0)
                                .map_err(err)?;
                            if Arc::ptr_eq(seg, s) {
                                break;
                            }
                        }
                        return Ok(Some(Hit {
                            index,
                            id: rid,
                            offset,
                        }));
                    }
                }
                match last {
                    Some(v) => cursor = v as i64 + if prev { -1 } else { 1 },
                    None => break,
                }
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::receiver::{Recording, Snapshot};
    fn packet(id: u64, bytes: Vec<u8>) -> Packet {
        Packet {
            id,
            at: 1796083200123,
            source: format!("127.0.0.1:{}", 8000 + id % 2).parse().unwrap(),
            overflow: false,
            length: bytes.len(),
            payload: bytes.into(),
        }
    }
    #[test]
    fn temporary_segments_evict_only_old_packets() {
        let mut h = History::default();
        for id in 1..=1100 {
            h.insert_batch(&[Entry {
                packet: packet(id, vec![id as u8; 65507]),
                log: None,
                pos: 0,
            }])
            .unwrap();
        }
        assert!(h.temp_size <= TEMP_LIMIT);
        let view = h.view();
        assert!(view.packet(1).is_err());
        assert_eq!(view.packet(1100).unwrap(), vec![1100u64 as u8; 65507]);
        let page = view.page(Some("127.0.0.1:8000"), -1, 3, 65505, 16).unwrap();
        assert_eq!(page.rows.last().unwrap().bytes.len(), 2);
        assert_eq!(page.rows.last().unwrap().id, 1100);
        let hit = view.find(None, Some(1099), &[], 0, false).unwrap().unwrap();
        assert_eq!(
            view.page(None, hit.index as i64, 1, 0, 2).unwrap().rows[0].id,
            1099
        );
    }
    #[test]
    fn enabling_recording_mid_preview_keeps_both_histories() {
        let h = Shared::default();
        let state = Arc::new(Mutex::new(Snapshot::default()));
        let log = std::env::temp_dir().join(format!("udp-history-test-{}.log", std::process::id()));
        fs::write(&log, b"previous\n").unwrap();
        let preview = super::super::preview::Preview::open(h.clone(), state.clone()).unwrap();
        {
            let w = Recording::open(None, state.clone(), preview.clone()).unwrap();
            for id in 1..=90 {
                assert!(w.send(packet(id, vec![id as u8]), true));
            }
        }
        {
            let w = Recording::open(
                Some(log.to_string_lossy().into()),
                state.clone(),
                preview.clone(),
            )
            .unwrap();
            assert!(w.send(packet(91, vec![0xCA, 0xFE]), true));
            assert!(w.send(packet(92, vec![]), false));
        }
        {
            let w = Recording::open(None, state, preview.clone()).unwrap();
            assert!(w.send(packet(93, vec![0xCA, 0xFE, 0xAA]), true));
        }
        drop(preview);
        let view = h.lock().view();
        assert_eq!(view.packet(1).unwrap(), vec![1]);
        assert_eq!(view.packet(91).unwrap(), vec![0xCA, 0xFE]);
        assert!(view.packet(92).is_err());
        let hit = view
            .find(Some("127.0.0.1:8001"), None, &[0xFE], 91, false)
            .unwrap()
            .unwrap();
        assert_eq!((hit.id, hit.offset), (93, 1));
        let lines = fs::read_to_string(&log).unwrap();
        assert_eq!(lines.lines().count(), 3);
        let expected = chrono::DateTime::from_timestamp_millis(1796083200123)
            .unwrap()
            .with_timezone(&chrono::Local);
        assert!(lines.contains(&format!(
            "[{}]\t91\t",
            expected.format("%Y-%m-%d %H:%M:%S%.3f")
        )));
        fs::remove_file(log).unwrap();
    }
}
