use serde::{Deserialize, Serialize};

pub const MAX_FRAME: usize = 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum Framing {
    Fixed {
        size: usize,
    },
    Sync {
        header: String,
    },
    Length {
        offset: usize,
        width: usize,
        little: bool,
        payload: bool,
        adjustment: i32,
    },
}

#[derive(Clone)]
pub(crate) enum Rule {
    Fixed(usize),
    Sync(Vec<u8>),
    Length {
        offset: usize,
        width: usize,
        little: bool,
        add: i64,
    },
}

impl Framing {
    pub(crate) fn compile(&self) -> Result<Rule, String> {
        match self {
            Self::Fixed { size } if (1..=MAX_FRAME).contains(size) => Ok(Rule::Fixed(*size)),
            Self::Fixed { .. } => Err("定长应为 1 至 1048576 字节".into()),
            Self::Sync { header } => {
                let hex: String = header.split_whitespace().collect();
                if hex.is_empty()
                    || hex.len() > 128
                    || hex.len() % 2 != 0
                    || !hex.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err("同步头须为 1 至 64 个十六进制字节".into());
                }
                Ok(Rule::Sync(
                    (0..hex.len())
                        .step_by(2)
                        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                        .collect(),
                ))
            }
            Self::Length {
                offset,
                width,
                little,
                payload,
                adjustment,
            } if matches!(width, 1 | 2 | 4) && *offset <= MAX_FRAME - width => Ok(Rule::Length {
                offset: *offset,
                width: *width,
                little: *little,
                add: i64::from(*adjustment) + if *payload { (offset + width) as i64 } else { 0 },
            }),
            Self::Length { .. } => Err("长度域的偏移或宽度超出范围".into()),
        }
    }
}

#[derive(Default)]
pub(crate) struct Decoder {
    pending: Vec<u8>,
    aligned: bool,
    searched: usize,
}
impl Decoder {
    pub(crate) fn pending_bytes(&self) -> &[u8] {
        &self.pending
    }

    pub fn feed(
        &mut self,
        rule: &Rule,
        bytes: &[u8],
        mut frame: impl FnMut(&[u8]),
    ) -> Result<(), String> {
        self.pending.extend_from_slice(bytes);
        let mut start = 0;
        loop {
            let buf = &self.pending[start..];
            let size = match rule {
                Rule::Fixed(n) => *n,
                Rule::Length {
                    offset,
                    width,
                    little,
                    add,
                } => {
                    let end = offset + width;
                    if buf.len() < end {
                        break;
                    }
                    let mut n = 0i64;
                    for i in 0..*width {
                        let index = if *little { end - 1 - i } else { offset + i };
                        n = (n << 8) | i64::from(buf[index]);
                    }
                    let total = n + add;
                    if !(end as i64..=MAX_FRAME as i64).contains(&total) {
                        return Err(format!("长度域解码得到无效帧长 {total}"));
                    }
                    total as usize
                }
                Rule::Sync(header) => {
                    if !self.aligned {
                        if let Some(pos) = memchr::memmem::find(buf, header) {
                            start += pos;
                            self.aligned = true;
                            self.searched = header.len();
                            continue;
                        }
                        start += buf.len().saturating_sub(header.len() - 1);
                        break;
                    }
                    if let Some(pos) = memchr::memmem::find(&buf[self.searched..], header) {
                        let n = self.searched + pos;
                        if n > MAX_FRAME {
                            return Err("同步头之间的帧超过 1 MiB".into());
                        }
                        self.searched = header.len();
                        n
                    } else {
                        if buf.len() > MAX_FRAME + header.len() - 1 {
                            return Err("同步头之间的帧超过 1 MiB".into());
                        }
                        self.searched =
                            header.len().max(buf.len().saturating_sub(header.len() - 1));
                        break;
                    }
                }
            };
            if buf.len() < size {
                break;
            }
            frame(&buf[..size]);
            start += size;
        }
        self.pending.drain(..start);
        Ok(())
    }
    pub fn finish(&self, rule: &Rule, mut frame: impl FnMut(&[u8])) -> bool {
        if self.aligned && matches!(rule, Rule::Sync(_)) && self.pending.len() <= MAX_FRAME {
            frame(&self.pending);
            true
        } else {
            self.pending.is_empty()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn decode(rule: Framing, input: &[u8], expected: &[&[u8]], complete: bool) {
        let rule = rule.compile().unwrap();
        for step in 1..=input.len() {
            let mut decoder = Decoder::default();
            let mut frames = vec![];
            for bytes in input.chunks(step) {
                decoder
                    .feed(&rule, bytes, |frame| frames.push(frame.to_vec()))
                    .unwrap();
            }
            assert_eq!(
                decoder.finish(&rule, |frame| frames.push(frame.to_vec())),
                complete
            );
            assert_eq!(frames, expected, "分段长度 {step}");
        }
    }
    #[test]
    fn fragmented_and_joined_frames() {
        decode(
            Framing::Fixed { size: 2 },
            &[1, 2, 3, 4, 5],
            &[&[1, 2], &[3, 4]],
            false,
        );
        decode(
            Framing::Sync {
                header: "AA 55".into(),
            },
            &[1, 0xaa, 1, 0xaa, 0x55, 3, 0xaa, 0x55, 8],
            &[&[0xaa, 0x55, 3], &[0xaa, 0x55, 8]],
            true,
        );
        decode(
            Framing::Length {
                offset: 1,
                width: 2,
                little: true,
                payload: true,
                adjustment: 1,
            },
            &[9, 1, 0, 4, 5, 9, 0, 0, 6],
            &[&[9, 1, 0, 4, 5], &[9, 0, 0, 6]],
            true,
        );
        decode(
            Framing::Length {
                offset: 0,
                width: 4,
                little: false,
                payload: false,
                adjustment: 0,
            },
            &[0, 0, 0, 5, 7, 0, 0],
            &[&[0, 0, 0, 5, 7]],
            false,
        );
    }
    #[test]
    fn invalid_sizes_cannot_grow_the_buffer() {
        let rule = Framing::Length {
            offset: 0,
            width: 4,
            little: false,
            payload: false,
            adjustment: 0,
        }
        .compile()
        .unwrap();
        for field in [0u32, 2, u32::MAX] {
            assert!(Decoder::default()
                .feed(&rule, &field.to_be_bytes(), |_| panic!())
                .is_err());
        }
        assert!(Framing::Fixed { size: 0 }.compile().is_err());
        assert!(Framing::Sync { header: "A".into() }.compile().is_err());
    }
}
