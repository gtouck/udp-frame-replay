use std::{
    cmp::Ordering,
    fmt::Debug,
    io::{self, Read, Write},
    time::Duration,
};

use super::contract::{
    Code, FlowControl, Parity, PortInfo, PortKind, PortRef, SerialConfig, SerialError, Stage,
};

pub(super) const IO_TIMEOUT: Duration = Duration::from_millis(50);

pub(super) struct Handles {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    pub write_error_may_transfer: bool,
}

pub(super) trait Backend: Send + Sync {
    fn list(&self) -> Result<Vec<PortInfo>, SerialError>;
    fn open(&self, config: &SerialConfig) -> Result<Handles, SerialError>;
}

pub(super) struct Native;

impl Backend for Native {
    fn list(&self) -> Result<Vec<PortInfo>, SerialError> {
        platform_ports()
    }

    fn open(&self, config: &SerialConfig) -> Result<Handles, SerialError> {
        let settings = LineSettings::from(config);
        native_open(
            serialport::new(&config.port.port_name, config.baud_rate)
                .data_bits(settings.data_bits)
                .stop_bits(settings.stop_bits)
                .parity(settings.parity)
                .flow_control(settings.flow_control)
                .timeout(IO_TIMEOUT),
            config,
            &settings,
        )
    }
}

pub(super) fn sort_ports(ports: &mut Vec<PortInfo>) {
    ports.sort_by(|a, b| {
        let a = a.port.port_name.as_bytes();
        let b = b.port.port_name.as_bytes();
        let priority = |name: &[u8]| !cfg!(target_os = "macos") || !name.starts_with(b"/dev/cu.");
        priority(a)
            .cmp(&priority(b))
            .then_with(|| natural_cmp(a, b))
            .then_with(|| a.cmp(b))
    });
    ports.dedup_by(|a, b| a.port.port_name == b.port.port_name);
}

fn natural_cmp(mut a: &[u8], mut b: &[u8]) -> Ordering {
    while let ([x, ..], [y, ..]) = (a, b) {
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let (left, rest_a) = digit_run(a);
            let (right, rest_b) = digit_run(b);
            let order = left.len().cmp(&right.len()).then_with(|| left.cmp(right));
            if order != Ordering::Equal {
                return order;
            }
            (a, b) = (rest_a, rest_b);
        } else {
            let order = x.to_ascii_lowercase().cmp(&y.to_ascii_lowercase());
            if order != Ordering::Equal {
                return order;
            }
            (a, b) = (&a[1..], &b[1..]);
        }
    }
    a.len().cmp(&b.len())
}

fn digit_run(name: &[u8]) -> (&[u8], &[u8]) {
    let end = name
        .iter()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(name.len());
    let (digits, rest) = name.split_at(end);
    let start = digits.iter().position(|b| *b != b'0').unwrap_or(end);
    (&digits[start..], rest)
}

#[cfg(not(target_os = "linux"))]
fn platform_ports() -> Result<Vec<PortInfo>, SerialError> {
    use serialport::SerialPortType;
    let ports =
        serialport::available_ports().map_err(|error| port_error(error, Stage::List, None))?;
    Ok(ports
        .into_iter()
        .map(|info| {
            let mut port = PortInfo {
                port: PortRef {
                    port_name: info.port_name,
                    ..PortRef::default()
                },
                kind: PortKind::Unknown,
                manufacturer: None,
                product: None,
            };
            port.kind = match info.port_type {
                SerialPortType::UsbPort(usb) => {
                    port.port.vid = Some(usb.vid);
                    port.port.pid = Some(usb.pid);
                    port.port.serial_number = usb.serial_number.filter(|value| !value.is_empty());
                    port.manufacturer = usb.manufacturer.filter(|value| !value.is_empty());
                    port.product = usb.product.filter(|value| !value.is_empty());
                    PortKind::Usb
                }
                SerialPortType::PciPort => PortKind::Pci,
                SerialPortType::BluetoothPort => PortKind::Bluetooth,
                SerialPortType::Unknown => PortKind::Unknown,
            };
            port
        })
        .collect())
}

#[cfg(target_os = "linux")]
fn platform_ports() -> Result<Vec<PortInfo>, SerialError> {
    let list = || -> libudev::Result<_> {
        let context = libudev::Context::new()?;
        let mut enumerator = libudev::Enumerator::new(&context)?;
        enumerator.match_subsystem("tty")?;
        Ok(enumerator.scan_devices()?.filter_map(udev_port).collect())
    };
    list().map_err(|error| io_error(&error.into(), Stage::List, None))
}

#[cfg(target_os = "linux")]
fn udev_port(device: libudev::Device) -> Option<PortInfo> {
    let name = device.devnode()?.to_str()?.to_owned();
    let rfcomm = device
        .sysname()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("rfcomm"));
    let mut parent = device.parent();
    if parent.is_none() && !rfcomm {
        return None;
    }

    let mut pci = false;
    let mut usb = None;
    while let Some(ancestor) = parent {
        match ancestor.subsystem().and_then(|value| value.to_str()) {
            Some("usb")
                if ancestor.devtype().and_then(|value| value.to_str()) == Some("usb_device") =>
            {
                usb = Some(ancestor);
                break;
            }
            Some("pci") => pci = true,
            _ => {}
        }
        parent = ancestor.parent();
    }

    let property = |key| {
        device
            .property_value(key)
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
    };
    let attr = |key| {
        usb.as_ref()?
            .attribute_value(key)?
            .to_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let id = |property_value: Option<&str>, attribute_value: Option<&str>| {
        u16::from_str_radix(property_value.or(attribute_value)?, 16).ok()
    };
    let kind = if rfcomm || property("ID_BUS") == Some("bluetooth") {
        PortKind::Bluetooth
    } else if usb.is_some() || property("ID_BUS") == Some("usb") {
        PortKind::Usb
    } else if pci {
        PortKind::Pci
    } else {
        PortKind::Unknown
    };

    Some(PortInfo {
        port: PortRef {
            port_name: name,
            vid: id(property("ID_VENDOR_ID"), attr("idVendor")),
            pid: id(property("ID_MODEL_ID"), attr("idProduct")),
            serial_number: property("ID_SERIAL_SHORT")
                .or_else(|| attr("serial"))
                .map(str::to_owned),
        },
        kind,
        manufacturer: attr("manufacturer")
            .or_else(|| property("ID_VENDOR_FROM_DATABASE"))
            .or_else(|| property("ID_VENDOR"))
            .map(str::to_owned),
        product: attr("product")
            .or_else(|| property("ID_MODEL_FROM_DATABASE"))
            .or_else(|| property("ID_MODEL"))
            .map(str::to_owned),
    })
}

struct LineSettings {
    data_bits: serialport::DataBits,
    stop_bits: serialport::StopBits,
    parity: serialport::Parity,
    flow_control: serialport::FlowControl,
}

impl From<&SerialConfig> for LineSettings {
    fn from(config: &SerialConfig) -> Self {
        use serialport::{DataBits, StopBits};
        Self {
            data_bits: match config.data_bits {
                5 => DataBits::Five,
                6 => DataBits::Six,
                7 => DataBits::Seven,
                8 => DataBits::Eight,
                _ => unreachable!("打开前已校验数据位"),
            },
            stop_bits: match config.stop_bits {
                1 => StopBits::One,
                2 => StopBits::Two,
                _ => unreachable!("打开前已校验停止位"),
            },
            parity: match config.parity {
                Parity::None => serialport::Parity::None,
                Parity::Odd => serialport::Parity::Odd,
                Parity::Even => serialport::Parity::Even,
            },
            flow_control: match config.flow_control {
                FlowControl::None => serialport::FlowControl::None,
                FlowControl::Hardware => serialport::FlowControl::Hardware,
                FlowControl::Software => serialport::FlowControl::Software,
            },
        }
    }
}

#[cfg(windows)]
fn native_open(
    builder: serialport::SerialPortBuilder,
    config: &SerialConfig,
    _: &LineSettings,
) -> Result<Handles, SerialError> {
    let reader = builder
        .open_native()
        .map_err(|error| open_error(error, config))?;
    verify_windows(&reader, config)?;
    let writer = reader
        .try_clone_native()
        .map_err(|error| open_error(error, config))?;
    Ok(Handles {
        reader: Box::new(reader),
        writer: Box::new(writer),
        write_error_may_transfer: true,
    })
}

#[cfg(windows)]
fn verify_windows(port: &serialport::COMPort, config: &SerialConfig) -> Result<(), SerialError> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Devices::Communication::{
        GetCommState, DCB, EVENPARITY, NOPARITY, ODDPARITY, ONESTOPBIT, TWOSTOPBITS,
    };

    // DCB 的 C 位域由 windows-sys 表示为一个整数。
    const PARITY: u32 = 1 << 1;
    const CTS: u32 = 1 << 2;
    const XON_XOFF: u32 = (1 << 8) | (1 << 9);
    const RTS_MASK: u32 = 0b11 << 12;
    const RTS_ENABLE: u32 = 1 << 12;
    // DCB 的字段均为整数，DCBlength 须在 GetCommState 前填写。
    let mut actual: DCB = unsafe { std::mem::zeroed() };
    actual.DCBlength = std::mem::size_of::<DCB>() as u32;
    if unsafe { GetCommState(port.as_raw_handle(), &mut actual) } == 0 {
        return Err(io_error(
            &io::Error::last_os_error(),
            Stage::Open,
            Some(&config.port.port_name),
        ));
    }
    let parity = match config.parity {
        Parity::None => (NOPARITY, false),
        Parity::Odd => (ODDPARITY, true),
        Parity::Even => (EVENPARITY, true),
    };
    let flow = match config.flow_control {
        FlowControl::None => 0,
        FlowControl::Software => XON_XOFF,
        FlowControl::Hardware => CTS | RTS_ENABLE,
    };
    let stop_bits = if config.stop_bits == 1 {
        ONESTOPBIT
    } else {
        TWOSTOPBITS
    };
    readback(config, "波特率", config.baud_rate, actual.BaudRate)?;
    readback(config, "数据位", config.data_bits, actual.ByteSize)?;
    readback(config, "停止位", stop_bits, actual.StopBits)?;
    readback(
        config,
        "校验",
        parity,
        (actual.Parity, actual._bitfield & PARITY != 0),
    )?;
    readback(
        config,
        "流控位",
        flow,
        actual._bitfield & (CTS | XON_XOFF | RTS_MASK),
    )
}

#[cfg(unix)]
fn native_open(
    builder: serialport::SerialPortBuilder,
    config: &SerialConfig,
    settings: &LineSettings,
) -> Result<Handles, SerialError> {
    use serialport::SerialPort;

    let reader = builder
        .open_native()
        .map_err(|error| open_error(error, config))?;
    let driver_error = |error| open_error(error, config);
    readback(
        config,
        "波特率",
        config.baud_rate,
        reader.baud_rate().map_err(driver_error)?,
    )?;
    readback(
        config,
        "数据位",
        settings.data_bits,
        reader.data_bits().map_err(driver_error)?,
    )?;
    readback(
        config,
        "停止位",
        settings.stop_bits,
        reader.stop_bits().map_err(driver_error)?,
    )?;
    readback(
        config,
        "校验",
        settings.parity,
        reader.parity().map_err(driver_error)?,
    )?;
    readback(
        config,
        "流控",
        settings.flow_control,
        reader.flow_control().map_err(driver_error)?,
    )?;
    posix_handles(reader, config)
}

#[cfg(unix)]
pub(super) fn posix_handles(
    reader: serialport::TTYPort,
    config: &SerialConfig,
) -> Result<Handles, SerialError> {
    use nix::{
        errno::Errno,
        fcntl::{fcntl, FcntlArg},
        libc,
    };
    use std::os::fd::AsRawFd;

    let fd = reader.as_raw_fd();
    let nonblocking = || -> nix::Result<()> {
        let flags = fcntl(fd, FcntlArg::F_GETFL)?;
        // fd 由 reader 持有。使用原整数位掩码保留 nix 未列出的驱动标志。
        Errno::result(unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) })?;
        Ok(())
    };
    nonblocking().map_err(|error| {
        io_error(
            &io::Error::from_raw_os_error(error as i32),
            Stage::Open,
            Some(&config.port.port_name),
        )
    })?;
    let writer = reader
        .try_clone_native()
        .map_err(|error| open_error(error, config))?;
    Ok(Handles {
        reader: Box::new(reader),
        writer: Box::new(PosixWriter(writer)),
        write_error_may_transfer: false,
    })
}

#[cfg(unix)]
struct PosixWriter(serialport::TTYPort);

#[cfg(unix)]
impl Write for PosixWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        use std::os::fd::AsRawFd;
        nix::unistd::write(self.0.as_raw_fd(), data)
            .map_err(|error| io::Error::from_raw_os_error(error as i32))
    }

    fn flush(&mut self) -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

fn readback<T: PartialEq + Debug>(
    config: &SerialConfig,
    field: &str,
    expected: T,
    actual: T,
) -> Result<(), SerialError> {
    if actual != expected {
        return Err(SerialError::new(
            Code::UnsupportedConfig,
            Stage::Open,
            Some(&config.port.port_name),
            format!("驱动读回{field}与请求不同（请求 {expected:?}，实际 {actual:?}）"),
        ));
    }
    Ok(())
}

fn open_error(error: serialport::Error, config: &SerialConfig) -> SerialError {
    let mut error = port_error(error, Stage::Open, Some(&config.port.port_name));
    error.message = format!(
        "请求波特率 {}，驱动返回 {}",
        config.baud_rate, error.message
    );
    error
}

fn port_error(error: serialport::Error, stage: Stage, name: Option<&str>) -> SerialError {
    use serialport::ErrorKind;
    let code = match error.kind {
        ErrorKind::NoDevice => Code::Unavailable,
        ErrorKind::InvalidInput
        | ErrorKind::Io(io::ErrorKind::InvalidInput | io::ErrorKind::Unsupported)
            if stage == Stage::Open =>
        {
            Code::UnsupportedConfig
        }
        ErrorKind::Io(io::ErrorKind::NotFound) if stage == Stage::Open => Code::Unavailable,
        ErrorKind::Io(io::ErrorKind::PermissionDenied) => Code::PermissionDenied,
        ErrorKind::Unknown
            if stage == Stage::Open && error.description == "Settings did not apply correctly" =>
        {
            Code::UnsupportedConfig
        }
        _ => Code::Io,
    };
    SerialError::new(code, stage, name, error.description)
}

pub(super) fn io_error(error: &io::Error, stage: Stage, name: Option<&str>) -> SerialError {
    use io::ErrorKind;
    let os_code = error.raw_os_error();
    let code = match error.kind() {
        ErrorKind::PermissionDenied => Code::PermissionDenied,
        ErrorKind::NotFound if stage == Stage::Open => Code::Unavailable,
        ErrorKind::BrokenPipe | ErrorKind::NotConnected
            if matches!(stage, Stage::Read | Stage::Write) =>
        {
            Code::Disconnected
        }
        _ if disconnected_os_code(os_code) && matches!(stage, Stage::Read | Stage::Write) => {
            Code::Disconnected
        }
        _ => Code::Io,
    };
    let mut result = SerialError::new(code, stage, name, error.to_string());
    result.os_code = os_code;
    result
}

#[cfg(windows)]
fn disconnected_os_code(code: Option<i32>) -> bool {
    use windows_sys::Win32::Foundation::{
        ERROR_DEVICE_NOT_CONNECTED, ERROR_DEVICE_REMOVED, ERROR_DEV_NOT_EXIST,
    };
    matches!(
        code.map(|value| value as u32),
        Some(ERROR_DEVICE_NOT_CONNECTED | ERROR_DEVICE_REMOVED | ERROR_DEV_NOT_EXIST)
    )
}

#[cfg(unix)]
fn disconnected_os_code(code: Option<i32>) -> bool {
    matches!(code, Some(nix::libc::ENODEV | nix::libc::ENXIO))
}
