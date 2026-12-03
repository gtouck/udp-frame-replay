# 串口调试模块设计

2026-12-03 · 独立评审定稿 · 供桌面前端、Rust 后端和联调人员实施，由项目负责人集成验收。

在运控测试助手的工具栏增加「串口调试」。工程师选定一个串口和线路参数，显式打开，核对待发字节，再从同一页查看设备回复。每个应用实例同时持有一个串口，可与网络调试、回放和接收监测并行。首版按字节流调试，记录保存在本进程内存中。切页继续收发，应用重新启动后由用户重新打开。

## 平台依据与支持范围

选端口、连接时应用线路参数的交互参照 Qt Serial Terminal。HEX、时间戳、发送后缀和定时发送参照 SerialTest。桌面 I/O 使用 `serialport` 4.10.1，实际写入数取驱动返回值。[Qt Serial Terminal](https://doc.qt.io/qt-6/qtserialport-terminal-example.html) · [SerialTest 中文说明](https://github.com/wh201906/SerialTest/blob/master/doc/README/README_zh_CN.md) · [serialport 4.10.1](https://docs.rs/serialport/4.10.1/serialport/)

| 平台 | 发现、打开与线路能力 |
| --- | --- |
| Windows | `available_ports()` 获取 COM 名，`COM10` 及以上原样传入，crate 处理设备路径前缀。原生打开使用零共享模式。`NoDevice` 可能来自访问拒绝、占用或端口消失，保留系统原文。该版本的 `Hardware` 用 CTS 暂停本机输出，RTS 保持有效。Windows 界面明确标作「硬件（CTS 控制发送，RTS 常有效）」。[枚举](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/windows/enumerate.rs) · [COM 打开与超时](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/windows/com.rs) · [流控映射](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/windows/dcb.rs#L264-L286) · [Microsoft DCB](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-dcb) |
| GNU/Linux 桌面 | `available_ports()` 的默认 libudev 分支会试开 `serial8250` 端口，刷新可能改变线路或漏掉占用的端口。Linux 的列表和打开前复核统一用 `libudev` 元数据枚举 `tty`，取有设备父项的节点及 `rfcomm`，读取 devnode、USB 标识和描述。枚举只访问元数据，允许实际打开时报告不可用。构建需 `pkg-config` 和 libudev 开发包，部署需运行库。真实打开沿用 crate 默认独占。[上游探测分支](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/enumerate.rs#L615-L643) · [libudev 枚举接口](https://docs.rs/libudev/0.3.0/libudev/struct.Enumerator.html) · [构建依赖](https://github.com/serialport/serialport-rs/blob/v4.10.1/README.md#dependencies) |
| macOS | IOKit 可同时列出同一设备的 `/dev/cu.*` 与 `/dev/tty.*`。保留两个完整路径，选择器优先列出供主动连接的 `cu.*`。按选中的路径独占打开。设置正波特率使用 `IOSSIOSPEED`，crate 的波特率读回值来自缓存。真实速率和流控由实物对端验证。[枚举行为](https://github.com/serialport/serialport-rs/blob/v4.10.1/README.md#overview) · [波特率设置](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/termios.rs#L88-L99) · [TTY 实现](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/tty.rs) |

仓库尚未引入 `serialport`。实施时锁定上述版本，在三平台分别基于现有锁文件构建。crate 声明的最低 Rust 为 1.59，项目清单声明 1.77，但现有锁文件中的 `time` 0.3.55 自身要求 1.88。使用项目可构建的工具链验收，整仓最低版本另由负责人维护。[项目清单](../src-tauri/Cargo.toml) · [项目锁文件](../src-tauri/Cargo.lock) · [上游清单](https://github.com/serialport/serialport-rs/blob/v4.10.1/Cargo.toml) · [time 0.3.55 清单](https://docs.rs/crate/time/0.3.55/source/Cargo.toml)

## 选端口、开线路（REQ-001）

首次进入显示「请选择端口」并枚举，页面可见时每 2 秒刷新，可手动刷新。枚举只允许一项在途，打开前的复核与已经开始的列表扫描串行。按完整端口名去重、自然排序，显示原名、可得的产品、厂商、VID/PID、序列号。空列表显示「未发现串口」并保留刷新入口。枚举失败保留过期列表、显示原因并禁用打开，成功刷新后恢复。

选择保留的条件是端口名仍存在，选择时非空的 `vid`、`pid`、`serialNumber` 逐项与本次相等。已知项变空也要求重选，新获得的身份字段可补入选择。端口消失或变更时说明原因，重新出现仍由用户选择。点击打开后，Rust 用新一轮枚举复核，随后只打开匹配项的系统端口名。复核与原生打开之间仍有拔插窗口。缺少序列号时，同型号设备可能具有完全相同的标识。会话中的配置取受理时快照，列表变化只作提示。

| 项目 | 首版选择与校验 |
| --- | --- |
| 波特率 | 默认 115200。预设 1200、2400、4800、9600、19200、38400、57600、115200、230400、460800、921600，允许自定义 1 至 4294967295 的整数。显示驱动拒绝的请求值和原因。 |
| 数据位、停止位、校验 | 数据位 5/6/7/8，停止位 1/2，校验无/奇/偶，默认 8N1。统一拒绝 5 数据位配 2 停止位，Windows 驱动规范排除该组合。首版选项遵循 crate 可表达的取值。[数据位与停止位](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/lib.rs) · [Windows 组合限制](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-dcb) |
| 流控 | 默认无，可选硬件和软件。Linux/macOS 的硬件选项使用 `CRTSCTS`，Windows 行为见上表。软件选项启用 XON/XOFF，驱动可能消费流控字节。做任意二进制回环对照时使用无流控。[POSIX 参数映射](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/termios.rs#L148-L165) |

只有显式「打开」才申请线路，应用启动、刷新、选择和插回设备均不会建立会话或发送。打开中可取消。打开后锁定端口和五项参数，显示如 `COM12 · 115200 · 8N1 · 无流控`。打开时设置并核对驱动可读回的线路项，明确不匹配则失败并释放资源。界面显示驱动接受的请求值，实际线路以对端为准。

## 编辑字节与定时发送（REQ-002、REQ-003）

| 操作 | 可观察行为 |
| --- | --- |
| HEX 与文本 | HEX 忽略空白、每两位一字节，错误定位到原文行列，禁用行尾。`00 0a FF` 只发 `00 0A FF`。文本按 UTF-8 编码，反斜线按字面处理。无、CR、LF、CRLF 四种行尾默认无，选定后在原文末尾追加一次。空正文加 CRLF 发 `0D 0A`。 |
| 单发与预览 | 共用 `payload(content, format, end, false)` 的一次编码结果。含行尾共 1–4096 字节，5/6/7/8 位允许的最大字节依次为 `1F/3F/7F/FF`，Rust 再验。预览显示目标、总长、行尾和前 32 字节及省略量。发送初始文本，记录初始 HEX，两者独立。草稿超过 16384 个 UTF-16 码元的输入或粘贴整次拒绝并提示，避免截短后误发。[现有编码器](../src/components/debugPayload.ts) |
| 定时 | 默认 1000 ms，合法整数 50–3,600,000 ms。Rust 用单调时钟，绑定会话、任务号、不可变载荷和间隔。满一周期首次写，完成后再等一周期。手动写跨过截止点时跳过该次，从手动写结束时再等满一周期。空闲写者唤醒迟到最多执行一次。草稿修改只影响下次启动。 |
| 竞争与停止 | 一个会话一个写者、一份定时载荷，最多受理一笔手动写。受理即占写槽，忙时立即返回 `busy`。重复启动同样返回 `busy`。停止只取消指定定时任务，先禁止新的写片段并唤醒写者，已开始的原生调用返回并记账后才应答。取消空闲定时任务时，无关的手动写可继续。驱动已接受的字节仍可能到达对端。 |

## 会话、阻塞 I/O 与恢复（REQ-004）

Tauri 独立管理 `SerialManager`。每次受理打开分配新的 `sessionId`，启动后台作业。成功时一个句柄读，一个克隆句柄交给唯一写者兼任定时调度。枚举、打开、读写和等待线程结束均离开 UI 与 Tauri 异步执行线程。状态锁只用于核对代号、预留写槽和发布快照。两端使用同一份固定配置，克隆后不再修改参数。[句柄克隆约束](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/lib.rs#L668-L680)

| 当前状态或事件 | 转换、应答与重试 |
| --- | --- |
| `closed/faulted` → 打开 | 先校验输入和预期旧 ID，再原子发布新 ID、配置、零计数、空错误和 `opening` SYS。`serial_open` 返回此次受理快照。后台重新枚举、核对、独占打开、配置并克隆，两端就绪才发布 `open`。中途失败先释放所有已得资源再发布 `faulted`，直接以失败会话的 ID 重试。历史记录跨会话保留。 |
| `opening/open` → 关闭 | 同代 `serial_close` 立即撤销写入许可，唤醒定时和 I/O，发布并返回 `closing` 受理快照。关闭中重复调用返回同代状态，`closed/faulted` 同代调用返回原终态。用户等到 `closed/faulted` 才能重新打开。旧打开即使迟到成功也只释放句柄。按锁内先后裁决并发事件，用户取消已受理后由取消产生的错误不改写终态。 |
| 正在关闭 | 在途读写返回的正数字节归入旧会话。先收回读写双方，完成最后一次记账，再集中释放句柄，才发布 `closed` 或 `faulted`。驱动迟迟不返回则继续显示「正在关闭，等待驱动」，状态和界面仍可用，重开返回 `busy`。新会话不能与旧线程共同持有线路。 |
| 读、写或设备故障 | 读超时和 `WouldBlock` 属空闲，`Interrupted` 检查取消后再读。持续零读退避 50 ms 并检查取消，`bytes_to_read()==0` 只表示当前队列为空。明确断开或不可恢复 I/O 错误时，首个观察者禁止新写、停定时、唤醒对端线程，进入 `closing` 时已可从 `lastError` 查看原因，回收完成进入 `faulted`。一个终止原因只记一条 `faulted` SYS。驱动持续空读且没有错误时，空闲拔出时刻不可知。枚举缺项只标记列表，恢复需手动重选和重开。 |
| 应用退出 | `ExitRequested` 先封住新请求并发起同一关闭流程。正常退出由后台等待资源回收，再让应用退出。若串口驱动卡住，最多给 2 秒清理宽限后继续进程退出，由 OS 收回句柄。需要延迟退出时，用 `prevent_exit` 和一次性放行标志调用 `AppHandle::exit`，避免重复拦截。普通关端口始终等待真实释放。沿用已有接收器的退出处理。[Tauri 退出事件](https://github.com/tauri-apps/tauri/blob/tauri-v2.11.5/crates/tauri/src/app.rs#L220-L237) · [仓库退出入口](../src-tauri/src/lib.rs) |

每次读最多 4096 字节，每次写最多 256 字节。每片在锁内取得许可即视为在途，释放锁再调用驱动。Windows 用 `COMMTIMEOUTS` 将读写超时设为 50 ms。Linux/macOS 的 crate 会清除 `O_NONBLOCK`，其写路径在等待就绪后仍调用阻塞 `write`。POSIX 适配器用 `open_native()`，克隆前用 `fcntl(F_GETFL/F_SETFL)` 保留原标志并加回 `O_NONBLOCK`，失败即结束打开。读沿用 crate 的 50 ms 就绪等待，写端用 `try_clone_native()` 保留原生 fd，在该 fd 上用 `nix::unistd::write` 单次非阻塞写，明确区分 `EAGAIN` 和真正的驱动错误。写完成以正数返回的累计量为准，发送和关闭均跳过可能阻塞的 `flush`/`tcdrain`。[POSIX 打开与 I/O](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/tty.rs#L544-L581) · [就绪等待](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/poll.rs#L25-L54) · [Windows I/O](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/windows/com.rs#L210-L287)

写者只按 `Ok(n>0)` 推进偏移。可确认零转移的 `Ok(0)`、`WouldBlock`（POSIX `EAGAIN`）或 `Interrupted`，先检查取消，再按原偏移重试。连续立即返回时使用可唤醒的 10 ms 退避。无进展期限按单调时钟取 1 秒与两个线路字符时长的较大者，每个确认字节重置期限。字符位数为起始位 1 加数据位、校验位数及停止位。到期报 `writeTimeout`，保留端口、停定时。结果不明的原生写错误立即结束会话，标记 `transferUnknown=true`，只入账已确认前缀。只有超时错误而缺少转移量的 Windows 原生写走这一分支。取消到达时先结算在途返回值，全量已确认则成功，尚有余量则返回 `canceled` 与已确认长度。再次发送由用户发起。

## Rust 与 TypeScript 的 IPC 合同

命令名为 `snake_case`，JSON 键为 `camelCase`。`U64` 是规范十进制字符串，范围 `"0"` 至 `"18446744073709551615"`，仅允许 ASCII 数字，非零值无前导零。会话号、任务号、记录号从 `"1"` 起，在同一进程内分配且不回绕。`"0"` 用于计数和游标，作为会话号或任务号时返回 `invalidArgument`。Rust 显式编解码，TS 线上传字符串，仅在比较、运算时用 `BigInt`。其他整数在线上为 JSON number，可空字段输出总是带键和 `null`。

| DTO | 最终字段与取值 |
| --- | --- |
| `PortRef` | `portName: string`，`vid: u16?`，`pid: u16?`，`serialNumber: string?`。`?` 代表可空。`PortInfo` 在同一层增加 `kind: usb/pci/bluetooth/unknown`、`manufacturer: string?`、`product: string?`。 |
| `SerialConfig` | `port: PortRef`，`baudRate: u32`，`dataBits: 5/6/7/8`，`stopBits: 1/2`，`parity: none/odd/even`，`flowControl: none/hardware/software`。数据位与停止位编码为数字。 |
| `SerialStatus` | `platform: windows/linux/macos`，`phase: closed/opening/open/closing/faulted`，`sessionId: U64?`，`config: SerialConfig?`，`repeat: RepeatInfo?`，`rxBytes: U64`，`txBytes: U64`，`rxCount: U64`，`txCount: U64`，`latestSeq: U64`，`lastError: SerialError?`。`platform` 为运行后端的平台，供线路选项使用。初始 `closed`，四个可空字段为 `null`，四个计数与序号为 `"0"`。终态保留最近一次受理的 ID、配置、计数和故障。 |
| `RepeatInfo`、`WriteReceipt` | `RepeatInfo` 含 `repeatId: U64`、`state: running/stopping`、`intervalMs: u32`、`byteLength: u32`。`WriteReceipt` 含 `sessionId: U64`、`written: u32`，只在全部字节被驱动确认后返回。 |
| `SerialRecord` | `seq: U64`，`sessionId: U64`，`portName: string`，`atMs: number`（可由 JS Date 表示的安全整数，Unix 毫秒），`direction: RX/TX/SYS`，`byteLength: u32`，`hex: string`（大写无空格，长度等于 `2 × byteLength`），`origin: manual/repeat/null`，`event: SysEvent?`，`note: string?`。TX 带 `origin`，RX/TX 的 `event/note` 均空。SYS 的长度为 0、`hex=""`、`origin=null`。 |
| `SysEvent` | `opening/opened/closing/closed/faulted/repeatStarted/repeatStopping/repeatStopped/writeFailed`。`note` 用于简短原因。终止性写错由 `faulted` 记因，可恢复写错用 `writeFailed`。 |
| `SerialView` | `status: SerialStatus`，`firstSeq: U64`，`nextAfter: U64`，`gap: U64`，`hasMore: boolean`，`records: SerialRecord[]`，均来自同一快照。`firstSeq` 为空环时取 `"0"`。 |
| `SerialError` | `code: invalidArgument/unsupportedConfig/busy/unavailable/permissionDenied/disconnected/notOpen/stale/writeTimeout/canceled/io`，`stage: list/open/read/write/repeat/close/view`，`message: string`，`portName: string?`，`osCode: i32?`，`written: u32?`，`transferUnknown: boolean`。已受理写失败含已确认长度（可为 0），其余错误 `written=null`。`transferUnknown` 默认 `false`，仅末次原生写的结果不明时标 `true`。有真实 OS 错误号才填 `osCode`。打开时笼统的 `NoDevice` 对应 `unavailable`，明确的权限错误才用 `permissionDenied`。确认配置不支持或读回不匹配用 `unsupportedConfig`，无法细分用 `io` 并附原文。 |

带参数的命令用同一个外层 `{request: {...}}`。表中列出 `request` 的内容，无参直接传 `{}`。Rust 在命令入口接收 JSON 并解为具体请求 DTO，字段类型或取值非法统一返回 `invalidArgument`。写载荷先验数组长度再复制，核对会话号和字节位宽后才调用驱动。领域拒绝返回 `Result<T, SerialError>`。Tauri 桥接失败或缺少外层参数可能产生非结构化拒绝，TS 区分 IPC 错误，显示「未取得操作结果」并重新取状态。`lastError` 只记录本会话实际打开或 I/O 失败，未受理的校验、`busy/stale` 与列表错误就地显示。新打开清除旧错误，打开态的可恢复写错在下一笔成功写后清除。

| 命令 | 请求字段 | 成功结果与并发条件 |
| --- | --- | --- |
| `serial_list_ports` | 无 | `PortInfo[]`，空数组表示本次成功但未枚举到端口。 |
| `serial_open` | `expectedSessionId: U64?`，`config: SerialConfig` | `SerialStatus`，取受理时的 `opening` 快照。`opening/open/closing` 一律返回 `busy`，其他状态须匹配最近 ID，首次传 `null`。后台复核端口已消失或身份改变时进入 `faulted`，`lastError.code` 分别为 `unavailable` 或 `stale`。 |
| `serial_close` | `sessionId: U64` | `SerialStatus`，受理及终态语义见状态表。迟到的旧 ID 永远返回 `stale`。 |
| `serial_send` | `sessionId: U64`，`data: number[]` | `WriteReceipt`。只在同代 `open` 写入。元素逐项为 0–255 整数，越过载荷上限或线路位宽直接拒绝。 |
| `serial_start_repeat` | `sessionId: U64`，`data: number[]`，`intervalMs: u32` | `SerialStatus`，受理时已含新 `repeatId`。只在同代 `open` 且上个任务已结束时建立。 |
| `serial_stop_repeat` | `sessionId: U64`，`repeatId: U64` | `SerialStatus`。取消中复用相同完成通知。刚停止且尚未被新任务取代的 ID 可重调，返回当前快照。旧任务 ID 返回 `stale`。只需记住本会话最近一个任务号。 |
| `serial_status`、`serial_view` | 状态无参数，记录 `afterSeq: U64` | 分别返回 `SerialStatus` 与 `SerialView`。记录首次传 `"0"`。 |

除 `serial_open` 外，状态变更先查会话号，错代返回 `stale`，同代写入在非打开态返回 `notOpen`。异步作业执行时再查代号和取消许可。`serial_send` 的一次完整请求为 `{"request":{"sessionId":"3","data":[65,13,10]}}`，成功结果是 `{"sessionId":"3","written":3}`，对应 TX 的 `hex` 为 `"410D0A"`。

## 记录、游标与后台活动（REQ-005、REQ-006）

RX 每次读到正数字节记一条，可能包含半帧或多帧。TX 每次逻辑发送至多一条，`hex` 只含驱动确认的前缀。整笔完成或中止时一次记账，分别以 `rxCount/txCount` 计非空记录条数，以 `rxBytes/txBytes` 累加其字节数。零字节失败只记 SYS，拒绝受理的请求均不入账。例如请求 5 字节，先确认 2 字节再超时，结果为 `written=2`、`txCount+1`、`txBytes+2`，同时留下一条故障说明。对端实收另行验证。

用原生读返回或逻辑写结束时的 Unix 毫秒显示本地 `HH:mm:ss.SSS`。进程内各会话共用从 `"1"` 开始的连续 `seq`，先后以入账顺序为准。每次可见状态变更与相应 SYS、RX 或 TX 在同一锁内发布，`latestSeq` 始终是进程最新记录序号。相同序号的状态内容一致。前端按 `latestSeq` 合并状态，按 `nextAfter` 推进记录，两者可相差数页。计数只在受理新会话时归零。

| 边界 | 容量与行为 |
| --- | --- |
| Rust 环 | 最多 2048 条、2 MiB 原始载荷。超过任一上限从最旧的整条开始淘汰。SYS 占一条，说明最多 256 个 UTF-8 字节，按字符边界截断。累计计数独立于环。沿用网络预览的容量量级。[现有预览容量](../src-tauri/src/debug_net.rs) |
| IPC 分页 | `afterSeq` 是独占下界，按 `seq > afterSeq` 取最旧开始的连续前缀，最多 128 条、64 KiB 原始载荷，恰好等于限额可以入页。锁内只取本页和状态，锁外转 HEX。64 KiB 载荷可产生 128 KiB HEX 字符，另计 JSON 元数据。`nextAfter` 取实返末条，空页原样返回。`hasMore` 当且仅当此快照尚有后续记录。 |
| 覆盖与越界 | 非空环 `gap = firstSeq.saturating_sub(afterSeq).saturating_sub(1)`，空环为 0。游标 4、首条 8，覆盖数为 3。`afterSeq == latestSeq` 得空页，`afterSeq > latestSeq` 报 `invalidArgument`。前端遇超前游标时清本地记录、游标、旧状态水位与在途响应，重新从 `"0"` 同步。畸形或超出 `u64` 的字符串直接拒绝。 |
| 前端存储与绘制 | 每页只解析一次 HEX，保留 `Uint8Array`、元数据和有界文本摘要，丢弃传输副本。前端同样至多 2048 条、2 MiB 原始数据，淘汰同步移除索引、行缓存和失效详情。固定单行高，虚拟列表仅挂载视口与上下各 6 行。HEX 行显示前 64 字节，文本行最多 64 个 Unicode 码点，超限显示省略。仅为选中的一条记录解出完整 `ByteGrid` 详情（≤4096 字节）。 |
| 文本显示 | 按入账顺序对当前会话的 RX、TX 分别增量解 UTF-8，两条流各保留最多 3 字节尾部。跨块字符归到补齐它的记录，非法字节显示 U+FFFD，CR/LF/NUL 以 `␍`、`␊`、`␀` 显示。分页与显示模式切换保留解码状态。遇到覆盖缺口，或按记录顺序读到 `closed/faulted` SYS、新会话首条时终结残片，在仍保留的旧行补 U+FFFD，再重置。分页携带的最新状态可以领先这些记录，解码边界取自已合并的记录。主动清屏直接丢弃旧流。HEX 和计数始终依据原始字节。 |
| 轮询与活动 | 串口页面常驻，只有一个状态来源。页面可见且未暂停时由 `serial_view.status` 更新界面和标签，每轮间隔 250 ms，积压时每轮最多串行取 4 页，随后让出事件循环并等下一轮。模块隐藏或暂停时只以 800 ms 轮询 `serial_status`。端口枚举独立按 REQ-001，仅在串口页可见时运行。整个文档隐藏时停前端轮询，重新可见立即同步。同类请求至多一项在途。React StrictMode 重挂载或迅速切页时，等旧请求结束再按当前代次发起下一次。后台读写、定时均与前端计时器无关。 |
| 恢复、清屏 | 切页、暂停、清屏或卸载使旧请求代次失效。记录轮询的代次及发起游标都匹配才合并一页，按 `seq` 去重，`gap` 每个缺口提示一次。恢复从最后实际接纳的 `nextAfter` 补拉。「清屏」先使在途页失效，读一次新 `serial_status`，以该快照 `latestSeq` 为边界，清本地行、缺口及解码器，随后只看边界之后的数据。取边界失败时保留原画面和游标。清屏、暂停和本地列表淘汰均不修改 Rust 环或会话计数。 |

## 界面、导航与并行文件归属（REQ-007）

串口页左侧为端口和线路，右上为时间、方向、端口、长度、正文、累计计数及缺口，右下为草稿、行尾、预览和定时控制。草稿及显示选项随页面保留。复用 `.input`、`.select`、`.btn`、`--chrome`、`--screen`、`--ink`、`--seam`、`--sig-live`、`--sig-error`、`--font-data`。沿用亮色 `light`、暗色 `dark`、Windows 98 `win98`、台式示波器 `scope`、工程记录纸 `ledger`、套色校样 `proof`、液态玻璃 `glass`。方向和运行状态均有文字。[主题清单](../src/theme.ts) · [主题令牌与导航断点](../src/styles.css)

串口页从状态可直接算出活动文字，优先显示「串口故障」「正在关闭」「正在打开」「定时停止中」「定时发送中」「串口发送失败」「串口已打开」，关闭为空。终止故障在回收中即可提示原因。仅在文字变化时通知 `App`，顶栏只消费这个短标签。`ToolPage` 增加 `serial`，≥1200 px 用工具标签，≤1199 px 用「切换模块」下拉。紧凑导航在所有选项内保留完整活动文字。外侧最多显示一个其他模块的活动标签及其余数量，优先显示串口故障或定时。窗口控制和回放操作始终可达。[页面挂载](../src/App.tsx) · [导航与现有二元组](../src/components/ChromeBar.tsx) · [1400×900 默认与 1000×640 下限](../src-tauri/tauri.conf.json)

| 实施方 | 独占修改的文件与交付接口 |
| --- | --- |
| Rust 后端 | `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/src/lib.rs`、新增 `src-tauri/src/serial_debug.rs` 及其同名子目录内的适配器和测试。注册独立状态和 8 个 `serial_*` 命令。GNU/Linux 直接声明 libudev，POSIX 显式依赖与上游相同的 `nix` 0.26（`fs` 功能），用于 `fcntl` 和单次非阻塞写。只替换枚举/打开和时钟以便测试，其余使用标准读写接口。`ports::local_ports` 是网络套接字查询，`debug_net` 和回放 `AppState` 分别持有自己的状态。[网络端口](../src-tauri/src/ports.rs) · [回放状态](../src-tauri/src/state.rs) |
| 串口前端 | 新增 `src/serialApi.ts`、`src/components/SerialDebugView.tsx`、`src/components/serial-debug.css` 与 `scripts/serial-debug.test.mjs`。交付默认导出 `SerialDebugView({visible, onActivityChange})`，签名为 `visible: boolean`、`onActivityChange: (label: string \| null) => void`，CSS 含 `[hidden]` 规则。负责 IPC 包装、轮询、预览、游标和呈现。复用 `formatClock`、`payload`、`OverlayScrollArea` 与 `ByteGrid`。网络预览固定上限 65507，网络记录带对端、拆帧和可扩展选区，串口使用自己的行模型和有界虚拟窗口。[字节编码](../src/components/debugPayload.ts) · [网络预览](../src/components/DebugSendPreview.tsx) · [网络记录](../src/components/DebugTranscript.tsx) · [字节详情](../src/components/ByteGrid.tsx) |
| 导航与联调 | `src/App.tsx`、`src/components/ChromeBar.tsx`、`src/styles.css`、`dev-preview.html`、新增 `scripts/check-serial-debug.mjs`、`testdata/serial-debug-contract.json`，以及依赖说明 `docs/BUILD.md`。先交付共享 JSON 样本供两方消费，同时实现 8 个预览命令，再挂载页面、接收活动文字并核对两种导航。`tool_activity` 仍由原导航读取 `[receive, debug]`。原有 `check-themes.mjs` 用作回归，串口断言归新脚本。[仓库预览入口](../dev-preview.html) · [现有主题检查](../scripts/check-themes.mjs) |

## 验收与联调

以下为实现后执行的通过条件。本次评审核对了仓库和上游源码，真机吞吐、驱动释放时延及拔插表现仍需实测。

| 场地与需求 | 设置、操作与通过条件 |
| --- | --- |
| 无硬件 · 发现与重试（REQ-001、004） | 假枚举依次给出空列表、两个端口、原名异序列号、原先已知字段消失、空列表回插和枚举失败。核对选择和过期态，列表扫描调用打开次数为 0。模拟占用、驱动拒绝、克隆失败，确认释放并可用失败会话 ID 重试。延迟打开时关闭并连续点重开，应一直 `busy`，释放延迟作业后只出现 `closed`。再用旧会话和任务号发送、关闭、停止，新会话和定时继续。 |
| 无硬件 · 字节与计数（REQ-002、005） | 8N1 发送「中A」加 CRLF，预览、写者和 TX 均为 `E4 B8 AD 41 0D 0A`。空文本加 CRLF 得 `0D 0A`。HEX `00 FF` 发两字节，`A`、`0G`、4097 字节、7 位下的 `80` 均拒绝。4096 字节可发。RX 注入 `E4`、一条 TX、再注入 `B8 AD`，第二条 RX 显示「中」，RX 为 2 条 3 字节。截断、非法 UTF-8 与清屏后首个不完整字符均可用 HEX 核对。 |
| 无硬件 · 阻塞与取消（REQ-003、004、005） | 分别测三条路径。假写者确认 `41 42` 后，先注入一次中断再成功，核对仅余字节进入驱动且只有一条完整 TX。另两条路径分别注入持续零进展和转移量未知的错误，已知零进展超时 `written=2`、`transferUnknown=false` 且保持打开，未知错误 `written=2`、`transferUnknown=true` 且终态为故障。两者均只有一条两字节 TX。零字节失败不增 TX 条数。阻塞定时原生写期间停止，停止应答等到释放屏障。推进时钟再无该任务新写。阻塞时关闭仍返回 `closing`，直到旧句柄释放。模拟卡驱动退出，宽限后仅放行一次。 |
| 无硬件 · 调度（REQ-003） | 假单调时钟覆盖 49、50、3,600,000、3,600,001 ms，只有中间两值合法。首周期前零写，跨过多个周期最多一写，慢写结束后等满下一周期。手动写占槽时定时跳过，定时占槽时手动返回 `busy`。同任务重复停止可重入，旧停止迟到不能取消新任务。 |
| 合同、容量与分页（REQ-004 至 006） | Rust 与 TS 消费同一 JSON。核对初始空值与结构化错误。预置大序号验证 `"9007199254740993"` 精确往返，`u64::MAX` 与最新号相等时返回空页。溢出、前导零、负数、数值型游标及 `data=[256]` 均报 `invalidArgument`。分别向空环注入 2049 条 1 字节和 513 条 4096 字节，各淘汰 1 条，累计字节不减。16 条 4096 字节正好一页，第 17 条在下一页。128 条 SYS 也正好一页。验空环、落后、恰好追平、超前游标及分页间淘汰。状态序号可超前，补页无重无漏，覆盖提示仅计一次。 |
| 浏览器 · 后台与渲染（REQ-005、006） | 预览桩记录调用次数。定时发送时切到网络页或暂停，串口 `serial_view` 新调用为零，摘要和导航仍更新。注入超过容量的数据后返回，缺口、计数及草稿正确。让旧页在清屏/恢复后才返回，确认不会回填。持续注入大记录时每次响应及前端原始缓存满足上限，列表 DOM ≤可视行数+12，正文满足预览上限，仅展开一份完整详情。WebView 重载恢复后台状态，关闭串口后网络仍能发送。 |
| 浏览器 · 七主题与导航（REQ-007） | 在真实串口组件上遍历七个主题，分别取 1400×900、1000×640，另测宽 1199/1200 的模式切换。用键盘访问刷新、开关、停止。构造长端口名、故障、RX/TX 及回放、接收、网络调试和串口同时活动。当前页、后台活动、完整端口名可读取，页面无横向溢出，窗口按钮和回放操作无重叠。 |
| 虚拟端口 · 桌面 IPC（REQ-001 至 006） | Windows 用系统可枚举的 com0com 配对（如 COM11↔COM12），Linux 用 raw、关闭回显的 PTY，测试枚举器只提供 slave 路径，运行真实打开和双向收发。另一个进程独占打开时报告原因，释放后可重开。macOS 的普通 PTY 用正波特率打开会因 `IOSSIOSPEED` 失败。用上游 `TTYPort::pair()` 注入已打开 slave 验证字节、短写和关闭，产品的正波特率打开另用真机验证。测试入口仅在测试构建使用。[com0com](https://com0com.sourceforge.net/) · [Python PTY](https://docs.python.org/3/library/pty.html#pty.openpty) · [上游 PTY 配对](https://github.com/serialport/serialport-rs/blob/v4.10.1/src/posix/tty.rs#L272-L299) |
| 真机 · 线路与流控（REQ-001、002、005） | 每个发布平台用电平相容、共地的双串口或可控对端。115200 8N1 下二进制往返逐字节相等。用对端或逻辑分析仪核对 9600 7E1、8N2 的 `55`。对端控制 CTS、另发 XOFF/XON，在线上观察停发，并在无进展期限内释放流控验证恢复与字节顺序。另一次保持阻塞至超时，检查解除后定时仍已停止，允许显式发新数据。Windows 同时记录 RTS 实际状态。驱动拒绝某组合时，显示阶段与原因并释放端口。 |
| 真机 · 拔插与释放（REQ-003、004、006） | 空闲和定时输出时各拔一次，分别记物理拔出、驱动首次报错、后台撤销写许可、界面告警时刻。收到终止错误后禁止新提交，前台可见窗口目标 2 秒内显示故障或正在回收。静默驱动记录「未报告断开」，更换设备前手动停发并关闭。已确认断开后再插回，显式重开及启动前应无新增 TX。正常驱动从点击关闭/退出起目标 1 秒内可由另一进程独占重开。附 OS、适配器、驱动版本和对端字节，超时列为该组合的实测问题。 |

集成时运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml`、`npm run build` 和 `node --test scripts/serial-debug.test.mjs`。先启动 `npm run dev`，再执行 `node scripts/check-serial-debug.mjs` 和 `node scripts/check-themes.mjs`。浏览器桩覆盖界面与合同，桌面、虚拟端口和真机各自记录实际通过项。[构建与预览说明](BUILD.md)

**负责人决定项**

首版可按上述合同并行实施。发布前需确认目标 OS、驱动与适配器清单，并指派实物验收。若现场要求从物理拔出起对静默驱动也在 2 秒内报警，或要求 Windows 按接收拥塞自动改变 RTS，需明确列入发布范围，分别补选定平台的设备通知或原生握手实现及实测。
