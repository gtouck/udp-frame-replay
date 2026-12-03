use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

pub(super) const MAX_PAYLOAD: usize = 4096;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct U64(pub u64);

impl Serialize for U64 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for U64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        if value.is_empty()
            || value.len() > 20
            || (value.len() > 1 && value.starts_with('0'))
            || !value.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(de::Error::custom("需要规范的无符号 64 位十进制字符串"));
        }
        value.parse().map(Self).map_err(de::Error::custom)
    }
}

impl U64 {
    pub(super) fn require_id(self, stage: Stage, label: &str) -> Result<(), SerialError> {
        if self.0 == 0 {
            return Err(SerialError::new(
                Code::InvalidArgument,
                stage,
                None,
                format!("{label} 必须大于 0"),
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortRef {
    pub port_name: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub serial_number: Option<String>,
}

impl PortRef {
    pub(super) fn matches(&self, actual: &Self) -> bool {
        self.port_name == actual.port_name
            && self.vid.map_or(true, |vid| actual.vid == Some(vid))
            && self.pid.map_or(true, |pid| actual.pid == Some(pid))
            && self
                .serial_number
                .as_deref()
                .filter(|value| !value.is_empty())
                .map_or(true, |value| actual.serial_number.as_deref() == Some(value))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PortKind {
    Usb,
    Pci,
    Bluetooth,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortInfo {
    #[serde(flatten)]
    pub port: PortRef,
    pub kind: PortKind,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Parity {
    None,
    Odd,
    Even,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FlowControl {
    None,
    Hardware,
    Software,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SerialConfig {
    pub port: PortRef,
    pub baud_rate: u32,
    pub data_bits: u8,
    pub stop_bits: u8,
    pub parity: Parity,
    pub flow_control: FlowControl,
}

impl SerialConfig {
    pub(super) fn validate(&self) -> Result<(), SerialError> {
        let error = |code, message| {
            SerialError::new(code, Stage::Open, Some(&self.port.port_name), message)
        };
        if self.port.port_name.trim().is_empty() || self.port.port_name.contains('\0') {
            return Err(error(Code::InvalidArgument, "串口名称无效"));
        }
        if self.baud_rate == 0 {
            return Err(error(Code::InvalidArgument, "波特率必须大于 0"));
        }
        if !(5..=8).contains(&self.data_bits) || !(1..=2).contains(&self.stop_bits) {
            return Err(error(Code::InvalidArgument, "数据位或停止位超出范围"));
        }
        if self.data_bits == 5 && self.stop_bits == 2 {
            return Err(error(Code::UnsupportedConfig, "5 数据位不能配 2 停止位"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    Closed,
    Opening,
    Open,
    Closing,
    Faulted,
}

impl Phase {
    pub(super) fn is_active(self) -> bool {
        matches!(self, Self::Opening | Self::Open | Self::Closing)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RepeatState {
    Running,
    Stopping,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RepeatInfo {
    pub repeat_id: U64,
    pub state: RepeatState,
    pub interval_ms: u32,
    pub byte_length: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SerialStatus {
    pub platform: &'static str,
    pub phase: Phase,
    pub session_id: Option<U64>,
    pub config: Option<SerialConfig>,
    pub repeat: Option<RepeatInfo>,
    pub rx_bytes: U64,
    pub tx_bytes: U64,
    pub rx_count: U64,
    pub tx_count: U64,
    pub latest_seq: U64,
    pub last_error: Option<SerialError>,
}

impl Default for SerialStatus {
    fn default() -> Self {
        Self {
            platform: std::env::consts::OS,
            phase: Phase::Closed,
            session_id: None,
            config: None,
            repeat: None,
            rx_bytes: U64(0),
            tx_bytes: U64(0),
            rx_count: U64(0),
            tx_count: U64(0),
            latest_seq: U64(0),
            last_error: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteReceipt {
    pub session_id: U64,
    pub written: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Code {
    InvalidArgument,
    UnsupportedConfig,
    Busy,
    Unavailable,
    PermissionDenied,
    Disconnected,
    NotOpen,
    Stale,
    WriteTimeout,
    Canceled,
    Io,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Stage {
    List,
    Open,
    Read,
    Write,
    Repeat,
    Close,
    View,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SerialError {
    pub code: Code,
    pub stage: Stage,
    pub message: String,
    pub port_name: Option<String>,
    pub os_code: Option<i32>,
    pub written: Option<u32>,
    pub transfer_unknown: bool,
}

impl SerialError {
    pub(super) fn new(
        code: Code,
        stage: Stage,
        port_name: Option<&str>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code,
            stage,
            message: message.into(),
            port_name: port_name.map(str::to_owned),
            os_code: None,
            written: None,
            transfer_unknown: false,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpenRequest {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub expected_session_id: Option<U64>,
    pub config: SerialConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloseRequest {
    pub session_id: U64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SendRequest {
    pub session_id: U64,
    pub data: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartRepeatRequest {
    pub session_id: U64,
    pub data: Value,
    pub interval_ms: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StopRepeatRequest {
    pub session_id: U64,
    pub repeat_id: U64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ViewRequest {
    pub after_seq: U64,
}

pub(super) fn decode<T: de::DeserializeOwned>(
    request: Value,
    stage: Stage,
) -> Result<T, SerialError> {
    // Value 的结构体反序列化也接受位置数组。IPC 只接受具名对象。
    if !request.is_object() {
        return Err(SerialError::new(
            Code::InvalidArgument,
            stage,
            None,
            "request 必须为 JSON 对象",
        ));
    }
    serde_json::from_value(request).map_err(|error| {
        SerialError::new(
            Code::InvalidArgument,
            stage,
            None,
            format!("参数无效（{error}）"),
        )
    })
}

pub(super) fn payload(
    data: Value,
    stage: Stage,
    config: &SerialConfig,
) -> Result<Vec<u8>, SerialError> {
    let error = |message: &str| {
        SerialError::new(
            Code::InvalidArgument,
            stage,
            Some(&config.port.port_name),
            message,
        )
    };
    let Value::Array(data) = data else {
        return Err(error("data 必须为字节数组"));
    };
    if !(1..=MAX_PAYLOAD).contains(&data.len()) {
        return Err(error("发送长度必须为 1–4096 字节"));
    }
    let max_byte = (1_u64 << config.data_bits) - 1;
    data.into_iter()
        .map(|value| match value.as_u64() {
            Some(byte) if byte <= max_byte => Ok(byte as u8),
            Some(byte) if byte <= u8::MAX.into() => Err(error("载荷字节超出当前线路位宽")),
            _ => Err(error("data 元素必须为 0–255 的整数")),
        })
        .collect()
}
