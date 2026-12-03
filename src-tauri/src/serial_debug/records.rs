use std::{collections::VecDeque, sync::Arc};

use serde::Serialize;

use super::contract::{Code, SerialError, SerialStatus, Stage, U64};

const MAX_RECORDS: usize = 2048;
const MAX_RECORD_BYTES: usize = 2 * 1024 * 1024;
const MAX_NOTE_BYTES: usize = 256;
const MAX_PAGE_RECORDS: usize = 128;
const MAX_PAGE_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Origin {
    Manual,
    Repeat,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum SysEvent {
    Opening,
    Opened,
    Closing,
    Closed,
    Faulted,
    RepeatStarted,
    RepeatStopping,
    RepeatStopped,
    WriteFailed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
enum Direction {
    Rx,
    Tx,
    Sys,
}

pub(super) enum Entry<'a> {
    Rx(&'a [u8]),
    Tx(Origin, &'a [u8]),
    Sys(SysEvent, Option<&'a str>),
}

struct Record {
    seq: U64,
    session_id: U64,
    port_name: String,
    at_ms: i64,
    direction: Direction,
    data: Box<[u8]>,
    origin: Option<Origin>,
    event: Option<SysEvent>,
    note: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SerialRecord {
    seq: U64,
    session_id: U64,
    port_name: String,
    at_ms: i64,
    direction: Direction,
    byte_length: u32,
    hex: String,
    origin: Option<Origin>,
    event: Option<SysEvent>,
    note: Option<String>,
}

impl From<&Record> for SerialRecord {
    fn from(record: &Record) -> Self {
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        let mut hex = String::with_capacity(2 * record.data.len());
        for &byte in &record.data {
            hex.push(HEX[usize::from(byte >> 4)] as char);
            hex.push(HEX[usize::from(byte & 15)] as char);
        }
        Self {
            seq: record.seq,
            session_id: record.session_id,
            port_name: record.port_name.clone(),
            at_ms: record.at_ms,
            direction: record.direction,
            byte_length: record.data.len() as u32,
            hex,
            origin: record.origin,
            event: record.event,
            note: record.note.clone(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SerialView {
    status: SerialStatus,
    first_seq: U64,
    next_after: U64,
    gap: U64,
    has_more: bool,
    records: Vec<SerialRecord>,
}

pub(super) struct Page {
    status: SerialStatus,
    first_seq: U64,
    next_after: U64,
    gap: U64,
    has_more: bool,
    records: Vec<Arc<Record>>,
}

impl From<Page> for SerialView {
    fn from(page: Page) -> Self {
        Self {
            status: page.status,
            first_seq: page.first_seq,
            next_after: page.next_after,
            gap: page.gap,
            has_more: page.has_more,
            records: page
                .records
                .iter()
                .map(|record| record.as_ref().into())
                .collect(),
        }
    }
}

#[derive(Default)]
pub(super) struct RecordRing {
    records: VecDeque<Arc<Record>>,
    bytes: usize,
}

impl RecordRing {
    pub(super) fn push(&mut self, status: &mut SerialStatus, at_ms: i64, entry: Entry<'_>) {
        let (direction, data, origin, event, note) = match entry {
            Entry::Rx(data) => {
                status.rx_count.0 = status.rx_count.0.saturating_add(1);
                status.rx_bytes.0 = status.rx_bytes.0.saturating_add(data.len() as u64);
                (Direction::Rx, data, None, None, None)
            }
            Entry::Tx(origin, data) => {
                status.tx_count.0 = status.tx_count.0.saturating_add(1);
                status.tx_bytes.0 = status.tx_bytes.0.saturating_add(data.len() as u64);
                (Direction::Tx, data, Some(origin), None, None)
            }
            Entry::Sys(event, note) => (Direction::Sys, &[][..], None, Some(event), note),
        };
        let seq = U64(status
            .latest_seq
            .0
            .checked_add(1)
            .expect("串口记录序号耗尽"));
        let record = Record {
            seq,
            session_id: status.session_id.expect("记录需要会话号"),
            port_name: status
                .config
                .as_ref()
                .expect("记录需要线路配置")
                .port
                .port_name
                .clone(),
            at_ms,
            direction,
            data: data.into(),
            origin,
            event,
            note: note.map(record_note),
        };
        self.bytes += data.len();
        self.records.push_back(Arc::new(record));
        while self.records.len() > MAX_RECORDS || self.bytes > MAX_RECORD_BYTES {
            let oldest = self.records.pop_front().expect("非空串口记录环");
            self.bytes -= oldest.data.len();
        }
        status.latest_seq = seq;
    }

    pub(super) fn page(&self, status: &SerialStatus, after_seq: U64) -> Result<Page, SerialError> {
        if after_seq > status.latest_seq {
            return Err(SerialError::new(
                Code::InvalidArgument,
                Stage::View,
                None,
                "记录游标超过最新序号",
            ));
        }
        let first_seq = self.records.front().map_or(U64(0), |record| record.seq);
        let gap = U64(first_seq.0.saturating_sub(after_seq.0).saturating_sub(1));
        let mut records = Vec::new();
        let mut bytes = 0;
        // 记录号连续，可直接跳到请求页的首条。
        let skip = after_seq.0.saturating_sub(first_seq.0.saturating_sub(1));
        let skip = skip.min(self.records.len() as u64) as usize;
        for record in self.records.iter().skip(skip).take(MAX_PAGE_RECORDS) {
            bytes += record.data.len();
            if bytes > MAX_PAGE_BYTES {
                break;
            }
            records.push(Arc::clone(record));
        }
        let next_after = records.last().map_or(after_seq, |record| record.seq);
        Ok(Page {
            status: status.clone(),
            first_seq,
            next_after,
            gap,
            has_more: self
                .records
                .back()
                .is_some_and(|record| record.seq > next_after),
            records,
        })
    }
}

fn record_note(note: &str) -> String {
    let mut end = note.len().min(MAX_NOTE_BYTES);
    while !note.is_char_boundary(end) {
        end -= 1;
    }
    note[..end].to_owned()
}
