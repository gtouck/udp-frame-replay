//! 接收日志的只读索引。每个有流量的秒保存来源统计和文件区间，载荷只在查看时读取。
use chrono::{Local, NaiveDateTime, TimeZone};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
};

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
#[derive(Clone, Copy, Deserialize)]
pub struct Rule {
    offset: usize,
    width: usize,
    little: bool,
}
#[derive(Default, Clone, Copy, Serialize)]
struct Counts {
    packets: u64,
    bytes: u64,
    jumps: u64,
    late: u64,
    repeats: u64,
    short: u64,
}
impl Counts {
    fn add(&mut self, v: Self) {
        self.packets += v.packets;
        self.bytes += v.bytes;
        self.jumps += v.jumps;
        self.late += v.late;
        self.repeats += v.repeats;
        self.short += v.short;
    }
}
#[derive(Default)]
struct Sequence {
    ranges: BTreeMap<i128, i128>,
    unique: u64,
}
impl Sequence {
    fn observe(&mut self, raw: u64, bits: usize, c: &mut Counts) {
        let modulus = 1i128 << bits;
        let mut n = i128::from(raw);
        if let Some((_, &high)) = self.ranges.last_key_value() {
            let delta = (n - high).rem_euclid(modulus);
            n = high
                + if delta > modulus / 2 {
                    delta - modulus
                } else {
                    delta
                };
            if self
                .ranges
                .range(..=n)
                .next_back()
                .is_some_and(|(_, &end)| end >= n)
            {
                c.repeats += 1;
                return;
            }
            if n < high {
                c.late += 1;
            }
            if n > high + 1 {
                c.jumps += 1;
            }
        }
        let end = self.ranges.remove(&(n + 1)).unwrap_or(n);
        if let Some((_, prev)) = self.ranges.range_mut(..n).next_back() {
            if *prev == n - 1 {
                *prev = end;
                self.unique += 1;
                return;
            }
        }
        self.ranges.insert(n, end);
        self.unique += 1;
    }
    fn missing(&self) -> u128 {
        self.ranges
            .first_key_value()
            .zip(self.ranges.last_key_value())
            .map_or(0, |((&lo, _), (_, &hi))| {
                (hi - lo + 1) as u128 - self.unique as u128
            })
    }
}
#[derive(Default)]
struct Second {
    sources: HashMap<SocketAddr, Counts>,
    first_anomaly: HashMap<SocketAddr, u64>,
    spans: Vec<(u64, u64)>,
}
#[derive(Default)]
struct Index {
    seconds: BTreeMap<i64, Second>,
    sources: BTreeMap<SocketAddr, Counts>,
    missing: HashMap<SocketAddr, u128>,
    read: u64,
    invalid: u64,
    done: bool,
    error: Option<String>,
}
struct Session {
    index: Mutex<Index>,
    file: Mutex<File>,
    size: u64,
    cancel: AtomicBool,
}
#[derive(Default)]
pub struct Analysis {
    sessions: Mutex<HashMap<u64, Arc<Session>>>,
    serial: AtomicU64,
}
impl Analysis {
    fn get(&self, id: u64) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .get(&id)
            .cloned()
            .ok_or("分析已关闭".into())
    }
}
struct Row<'a> {
    at: i64,
    id: u64,
    source: SocketAddr,
    length: usize,
    hex: &'a str,
}
fn parse<'a>(line: &'a [u8], cache: &mut (String, i64)) -> Option<Row<'a>> {
    let mut fields = std::str::from_utf8(line)
        .ok()?
        .trim_end_matches(['\r', '\n'])
        .splitn(5, '\t');
    let stamp = fields.next()?;
    let at = if let Some(stamp) = stamp.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let (seconds, ms) = stamp.rsplit_once('.')?;
        if ms.len() != 3 {
            return None;
        }
        if cache.0 != seconds {
            let t = NaiveDateTime::parse_from_str(seconds, "%Y-%m-%d %H:%M:%S").ok()?;
            cache.1 = Local.from_local_datetime(&t).earliest()?.timestamp_millis();
            cache.0.clear();
            cache.0.push_str(seconds);
        }
        cache.1 + ms.parse::<u32>().ok()? as i64
    } else {
        let ms = stamp.parse::<i64>().ok()?;
        chrono::DateTime::from_timestamp_millis(ms)?;
        ms
    };
    let id = fields.next()?.parse().ok()?;
    let source = fields.next()?.parse().ok()?;
    let length: usize = fields.next()?.parse().ok()?;
    let hex = fields.next()?;
    (length.checked_mul(2)? == hex.len() && hex.bytes().all(|c| c.is_ascii_hexdigit())).then_some(
        Row {
            at,
            id,
            source,
            length,
            hex,
        },
    )
}
fn value(row: &Row, rule: Rule) -> Option<u64> {
    let hex = row
        .hex
        .get(rule.offset.checked_mul(2)?..rule.offset.checked_add(rule.width)?.checked_mul(2)?)?;
    let n = u64::from_str_radix(hex, 16).ok()?;
    Some(if rule.little {
        n.swap_bytes() >> (64 - rule.width * 8)
    } else {
        n
    })
}
// 限制单条坏记录的内存占用；超长行消费到换行后按一条无效记录处理。
fn next_line(r: &mut impl BufRead, line: &mut Vec<u8>) -> std::io::Result<usize> {
    const LIMIT: usize = 2 * 1024 * 1024 + 512;
    line.clear();
    let n = r.take((LIMIT + 1) as u64).read_until(b'\n', line)?;
    if n <= LIMIT {
        return Ok(n);
    }
    let mut total = n;
    if line.last() != Some(&b'\n') {
        loop {
            let buf = r.fill_buf()?;
            if buf.is_empty() {
                break;
            }
            let end = memchr::memchr(b'\n', buf);
            let count = end.map_or(buf.len(), |i| i + 1);
            r.consume(count);
            total += count;
            if end.is_some() {
                break;
            }
        }
    }
    line.clear();
    Ok(total)
}
fn scan(session: &Session, file: File, rule: Option<Rule>) -> Result<()> {
    let mut r = BufReader::new(file.take(session.size));
    let mut pos = 0;
    let mut line = Vec::new();
    let mut seq: HashMap<SocketAddr, Sequence> = HashMap::new();
    let mut cache = Default::default();
    while pos < session.size && !session.cancel.load(Ordering::Relaxed) {
        let mut batch = Vec::with_capacity(256);
        let batch_start = pos;
        let mut invalid = 0;
        for _ in 0..256 {
            if session.cancel.load(Ordering::Relaxed) {
                return Ok(());
            }
            let n = next_line(&mut r, &mut line).map_err(err)? as u64;
            if n == 0 {
                if pos < session.size {
                    return Err("日志在扫描期间被截断".into());
                }
                break;
            }
            if let Some(row) = parse(&line, &mut cache) {
                let mut c = Counts {
                    packets: 1,
                    bytes: row.length as u64,
                    ..Counts::default()
                };
                let mut missing = 0;
                if let Some(rule) = rule {
                    if let Some(v) = value(&row, rule) {
                        let track = seq.entry(row.source).or_default();
                        track.observe(v, rule.width * 8, &mut c);
                        missing = track.missing();
                    } else {
                        c.short = 1;
                        missing = seq.get(&row.source).map_or(0, Sequence::missing);
                    }
                }
                batch.push((
                    row.at.div_euclid(1000),
                    row.source,
                    pos,
                    pos + n,
                    c,
                    missing,
                ));
            } else {
                invalid += 1
            }
            pos += n;
            if pos - batch_start >= 2 * 1024 * 1024 {
                break;
            }
        }
        let mut idx = session.index.lock();
        for (time, source, start, end, c, missing) in batch {
            let sec = idx.seconds.entry(time).or_default();
            if let Some(span) = sec.spans.last_mut().filter(|span| span.1 == start) {
                span.1 = end
            } else {
                sec.spans.push((start, end))
            }
            sec.sources.entry(source).or_default().add(c);
            if c.jumps + c.late + c.repeats + c.short > 0 {
                sec.first_anomaly.entry(source).or_insert(start);
            }
            idx.sources.entry(source).or_default().add(c);
            idx.missing.insert(source, missing);
        }
        idx.read = pos;
        idx.invalid += invalid;
    }
    Ok(())
}
#[tauri::command]
pub async fn analysis_open(
    state: tauri::State<'_, Analysis>,
    path: String,
    rule: Option<Rule>,
) -> Result<u64> {
    if rule.is_some_and(|r| !matches!(r.width, 1 | 2 | 4 | 8)) {
        return Err("序号宽度无效".into());
    }
    let reader = File::open(&path).map_err(err)?;
    let metadata = reader.metadata().map_err(err)?;
    if !metadata.is_file() {
        return Err("请选择普通日志文件".into());
    }
    let size = metadata.len();
    let session = Arc::new(Session {
        file: Mutex::new(File::open(path).map_err(err)?),
        size,
        index: Default::default(),
        cancel: false.into(),
    });
    let id = state.serial.fetch_add(1, Ordering::Relaxed) + 1;
    let worker = session.clone();
    std::thread::Builder::new()
        .name("log-analysis".into())
        .spawn(move || {
            let result = scan(&worker, reader, rule);
            let mut index = worker.index.lock();
            index.error = result.err();
            index.done = true;
        })
        .map_err(err)?;
    state.sessions.lock().insert(id, session);
    Ok(id)
}
#[tauri::command]
pub fn analysis_close(state: tauri::State<'_, Analysis>, id: u64) {
    if let Some(s) = state.sessions.lock().remove(&id) {
        s.cancel.store(true, Ordering::Relaxed)
    }
}
#[derive(Serialize)]
pub struct View {
    start: i64,
    end: i64,
    step: i64,
    bins: Vec<Counts>,
    sources: Vec<SocketAddr>,
    total: Counts,
    missing: String,
    read: u64,
    size: u64,
    invalid: u64,
    done: bool,
    error: Option<String>,
}
impl Session {
    fn view(&self, source: Option<SocketAddr>) -> View {
        let i = self.index.lock();
        let start = i.seconds.first_key_value().map_or(0, |(t, _)| *t);
        let end = i.seconds.last_key_value().map_or(start, |(t, _)| *t);
        let step = (end - start + 480) / 480;
        let mut bins = vec![Counts::default(); ((end - start) / step + 1) as usize];
        for (&time, s) in &i.seconds {
            let bin = &mut bins[((time - start) / step) as usize];
            if let Some(src) = source {
                if let Some(&c) = s.sources.get(&src) {
                    bin.add(c)
                }
            } else {
                for &c in s.sources.values() {
                    bin.add(c)
                }
            }
        }
        let mut total = Counts::default();
        for &c in &bins {
            total.add(c)
        }
        let missing = i
            .missing
            .iter()
            .filter(|(s, _)| source.map_or(true, |src| src == **s))
            .map(|(_, n)| *n)
            .sum::<u128>()
            .to_string();
        View {
            start,
            end,
            step,
            bins,
            sources: i.sources.keys().copied().collect(),
            total,
            missing,
            read: i.read,
            size: self.size,
            invalid: i.invalid,
            done: i.done,
            error: i.error.clone(),
        }
    }
}
#[tauri::command]
pub fn analysis_second(state: tauri::State<'_, Analysis>, id: u64, time: i64, source: Option<SocketAddr>) -> Result<(u64,u64)> {
    let session = state.get(id)?;
    let index = session.index.lock();
    let mut total = Counts::default();
    if let Some(second) = index.seconds.get(&time) {
        match source {
            Some(src) => total = second.sources.get(&src).copied().unwrap_or_default(),
            None => second.sources.values().for_each(|c| total.add(*c)),
        }
    }
    Ok((total.bytes,total.packets))
}
#[tauri::command]
pub async fn analysis_view(
    state: tauri::State<'_, Analysis>,
    id: u64,
    source: Option<SocketAddr>,
) -> Result<View> {
    let s = state.get(id)?;
    tauri::async_runtime::spawn_blocking(move || s.view(source))
        .await
        .map_err(err)
}
#[derive(Serialize)]
pub struct Packet {
    id: u64,
    at: i64,
    source: SocketAddr,
    length: usize,
    pos: u64,
    preview: String,
}
#[tauri::command]
pub async fn analysis_anomaly(
    state: tauri::State<'_, Analysis>,
    id: u64,
    time: i64,
    source: Option<SocketAddr>,
) -> Result<Option<(i64, u64)>> {
    let s = state.get(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let idx = s.index.lock();
        let ordered = idx
            .seconds
            .range((std::ops::Bound::Excluded(time), std::ops::Bound::Unbounded))
            .chain(idx.seconds.range(..=time));
        for (&second, bucket) in ordered {
            if let Some(pos) = bucket
                .first_anomaly
                .iter()
                .filter(|(src, _)| source.map_or(true, |v| v == **src))
                .map(|(_, p)| *p)
                .min()
            {
                return Some((second, pos));
            }
        }
        None
    })
    .await
    .map_err(err)
}
#[derive(Serialize)]
pub struct Page {
    rows: Vec<Packet>,
    next: Option<u64>,
}
impl Session {
    fn page(&self, time: i64, source: Option<SocketAddr>, cursor: u64) -> Result<Page> {
        let spans = self
            .index
            .lock()
            .seconds
            .get(&time)
            .filter(|s| source.map_or(true, |src| s.sources.contains_key(&src)))
            .map(|s| s.spans.clone())
            .unwrap_or_default();
        let mut file = self.file.lock();
        let mut r = BufReader::new(&mut *file);
        let mut rows = Vec::new();
        let mut line = Vec::new();
        let mut cache = Default::default();
        for (start, end) in spans {
            let mut pos = start.max(cursor);
            if pos >= end {
                continue;
            }
            r.seek(SeekFrom::Start(pos)).map_err(err)?;
            while pos < end {
                let n = next_line(&mut r, &mut line).map_err(err)? as u64;
                if n == 0 {
                    return Err("日志已被截断".into());
                }
                if let Some(p) = parse(&line, &mut cache).filter(|p| {
                    p.at.div_euclid(1000) == time && source.map_or(true, |src| src == p.source)
                }) {
                    if rows.len() == 50 {
                        return Ok(Page {
                            rows,
                            next: Some(pos),
                        });
                    }
                    rows.push(Packet {
                        id: p.id,
                        at: p.at,
                        source: p.source,
                        length: p.length,
                        pos,
                        preview: p.hex[..p.hex.len().min(48)].into(),
                    });
                }
                pos += n;
            }
        }
        Ok(Page { rows, next: None })
    }
}
#[tauri::command]
pub async fn analysis_page(
    state: tauri::State<'_, Analysis>,
    id: u64,
    time: i64,
    source: Option<SocketAddr>,
    cursor: u64,
) -> Result<Page> {
    let s = state.get(id)?;
    tauri::async_runtime::spawn_blocking(move || s.page(time, source, cursor))
        .await
        .map_err(err)?
}
#[tauri::command]
pub async fn analysis_packet(
    state: tauri::State<'_, Analysis>,
    id: u64,
    pos: u64,
) -> Result<Vec<u8>> {
    let s = state.get(id)?;
    tauri::async_runtime::spawn_blocking(move || {
        if pos >= s.size {
            return Err("无效的日志位置".into());
        }
        let mut f = s.file.lock();
        f.seek(SeekFrom::Start(pos)).map_err(err)?;
        let mut line = Vec::new();
        next_line(&mut BufReader::new(&mut *f), &mut line).map_err(err)?;
        let p = parse(&line, &mut Default::default()).ok_or("日志记录已改变")?;
        (0..p.hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&p.hex[i..i + 2], 16).map_err(err))
            .collect()
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sequence_wrap_reorder_and_duplicate() {
        for bits in [8, 16, 32, 64] {
            let mut track = Sequence::default();
            let mut c = Counts::default();
            let mask = ((1u128 << bits) - 1) as u64;
            for n in [mask - 1, 0, mask, 0, 2] {
                track.observe(n, bits, &mut c)
            }
            assert_eq!((c.jumps, c.late, c.repeats, track.missing()), (2, 1, 1, 1));
        }
        let mut t = Sequence::default();
        let mut c = Counts::default();
        for n in [100, 102, 101] {
            t.observe(n, 8, &mut c)
        }
        assert_eq!((t.missing(), c.late, c.repeats), (0, 1, 0));
    }
    #[test]
    fn index_filters_pages_and_skips_invalid_lines() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!(
            "analysis-test-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_micros()
        ));
        let mut f = File::create(&path).unwrap();
        for id in 0..61 {
            writeln!(
                f,
                "[2026-12-01 12:12:00.123]\t{id}\t127.0.0.1:1\t2\t{id:02X}00"
            )
            .unwrap();
        }
        writeln!(
            f,
            "bad line\n[2026-12-01 12:12:02.123]\t61\t127.0.0.1:2\t0\t"
        )
        .unwrap();
        drop(f);
        let f = File::open(&path).unwrap();
        let s = Session {
            size: f.metadata().unwrap().len(),
            file: Mutex::new(File::open(&path).unwrap()),
            index: Default::default(),
            cancel: false.into(),
        };
        scan(
            &s,
            f,
            Some(Rule {
                offset: 0,
                width: 2,
                little: true,
            }),
        )
        .unwrap();
        let v = s.view(None);
        assert_eq!(
            (
                v.total.packets,
                v.total.bytes,
                v.invalid,
                v.total.short,
                v.missing.as_str()
            ),
            (62, 122, 1, 1, "0")
        );
        assert_eq!(v.bins[1].packets, 0);
        let source = "127.0.0.1:1".parse().unwrap();
        let page = s.page(v.start, Some(source), 0).unwrap();
        assert_eq!(page.rows.len(), 50);
        let tail = s.page(v.start, Some(source), page.next.unwrap()).unwrap();
        assert_eq!((tail.rows.len(), tail.rows[0].id), (11, 50));
        assert!(tail.next.is_none());
        assert_eq!(s.view(Some(source)).total.packets, 61);
        assert!(s.page(v.end, Some(source), 0).unwrap().rows.is_empty());
        drop(s);
        std::fs::remove_file(path).unwrap();
    }
}
