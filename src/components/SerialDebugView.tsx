import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { formatClock } from "../api";
import {
  MAX_DRAFT_UNITS, MAX_REPEAT_MS, MIN_REPEAT_MS, SYS_LABELS,
  createSerialMonitor, flowControlLabel, formatHex, isSerialError, parseInteger, portMatches,
  previewSerialPayload, serialActivity, serialApi, serialErrorText,
  type DataBits, type FlowControl, type LineEnding, type Parity, type PortRef,
  type SerialConfig, type SerialLine, type SerialStatus, type StopBits, type U64, type WriteReceipt,
} from "../serialApi";
import AppDialog from "./AppDialog";
import ByteGrid from "./ByteGrid";
import type { DebugFormat } from "./debugPayload";
import OverlayScrollArea from "./OverlayScrollArea";
import "./serial-debug.css";

type Monitor = ReturnType<typeof createSerialMonitor>;
type Snapshot = ReturnType<Monitor["snapshot"]>;
type Action = "open" | "close" | "send" | "startRepeat" | "stopRepeat";
type Feedback = { message: string; error: boolean };
type LineSettings = Omit<SerialConfig, "port" | "baudRate"> & { baudRate: string };

const baudPresets = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const lineEndings = [
  ["", "无"], ["\r", "CR"], ["\n", "LF"], ["\r\n", "CRLF"],
] as const;
const endingLabel = (ending: LineEnding) => lineEndings.find(value => value[0] === ending)?.[1] ?? "无";
const hexWord = (value: number) => value.toString(16).toUpperCase().padStart(4, "0");
const portId = (port: PortRef) => {
  if (port.vid === null && port.pid === null) return null;
  const hex = (value: number | null) => value === null ? "—" : hexWord(value);
  return hex(port.vid) + " / " + hex(port.pid);
};

function lineSummary(config: SerialConfig, platform: SerialStatus["platform"]): string {
  const parity = { none: "N", odd: "O", even: "E" }[config.parity];
  return [
    config.port.portName, config.baudRate, "" + config.dataBits + parity + config.stopBits,
    flowControlLabel(config.flowControl, platform),
  ].join(" · ");
}

function SerialLineControls({
  snapshot, monitor, settings, changeSettings, pending, error, onOpen, onClose,
}: {
  snapshot: Snapshot;
  monitor: Monitor;
  settings: LineSettings;
  changeSettings: (settings: LineSettings) => void;
  pending: ReadonlySet<Action>;
  error: string | null;
  onOpen: (config: SerialConfig) => void;
  onClose: (sessionId: U64) => void;
}) {
  const baudInput = useId();
  const { status, selected, ports } = snapshot;
  const platform = status?.platform;
  const phase = status?.phase;
  const locked = phase === "opening" || phase === "open" || phase === "closing";
  const config = locked ? status?.config ?? null : null;
  const form = config ? { ...config, baudRate: String(config.baudRate) } : settings;
  const port = config?.port ?? selected;
  const knownPort = port && ports.find(candidate => portMatches(port, candidate));
  const baudRate = parseInteger(form.baudRate, 1, 4294967295);
  const invalidConfig = baudRate === null ? "波特率须为 1 至 4294967295 的整数"
    : form.dataBits === 5 && form.stopBits === 2 ? "5 数据位不能配 2 停止位" : null;
  const fault = phase !== "open" && status?.lastError ? serialErrorText(status.lastError) : null;
  const sessionLabel = phase === "closing" ? "正在关闭，等待驱动"
    : phase === "opening" ? "正在打开" : phase === "open" ? "已打开"
    : phase === "faulted" ? "串口故障" : status ? "未打开" : "正在同步串口状态";
  const canOpen = status !== null && !locked && !pending.has("open") && !pending.has("close") &&
    snapshot.portsReady && snapshot.listError === null && selected !== null && invalidConfig === null;
  const configLocked = locked || pending.has("open");

  return <aside className="serial-line-panel" aria-label="串口线路">
    <OverlayScrollArea className="serial-line-scroll" label="端口与线路设置">
      <section className="serial-settings">
        <div className="serial-section-head">
          <h2>端口</h2>
          <button type="button" className="btn btn-slim" onClick={monitor.refreshPorts} disabled={snapshot.listing}>刷新</button>
        </div>
        <select aria-label="串口端口" className="select" value={port?.portName ?? ""}
          disabled={configLocked || snapshot.listError !== null || !snapshot.portsReady}
          onChange={event => monitor.selectPort(event.target.value)}>
          <option value="">请选择端口</option>
          {port && !ports.some(candidate => candidate.portName === port.portName) &&
            <option value={port.portName}>{port.portName}</option>}
          {ports.map(candidate => <option value={candidate.portName} key={candidate.portName}>
            {candidate.product ? candidate.portName + " · " + candidate.product : candidate.portName}
          </option>)}
        </select>
        {snapshot.listError !== null && <p className="serial-alert" role="alert">端口列表已过期 · {snapshot.listError}</p>}
        {snapshot.listError === null && snapshot.portsReady && ports.length === 0 &&
          <p className="serial-muted" role="status">未发现串口</p>}
        {!snapshot.portsReady && snapshot.listing && <p className="serial-muted" role="status">正在枚举串口</p>}
        {snapshot.selectionNotice &&
          <p className="serial-muted" role="status">{snapshot.selectionNotice}</p>}
        {config && snapshot.portsReady && snapshot.listError === null && !knownPort && !snapshot.selectionNotice &&
          <p className="serial-muted" role="status">当前线路的端口已离开列表或设备标识已更改</p>}
        {port && <dl className="serial-port-meta">
          <dt>端口</dt><dd title={port.portName}>{port.portName}</dd>
          {knownPort && knownPort.product && <><dt>产品</dt><dd>{knownPort.product}</dd></>}
          {knownPort && knownPort.manufacturer && <><dt>厂商</dt><dd>{knownPort.manufacturer}</dd></>}
          {portId(port) && <><dt>VID/PID</dt><dd>{portId(port)}</dd></>}
          {port.serialNumber && <><dt>序列号</dt><dd>{port.serialNumber}</dd></>}
        </dl>}
      </section>
      <fieldset className="serial-settings serial-parameters" disabled={configLocked}>
        <legend>线路设置</legend>
        <div className="serial-baud-row">
          <label htmlFor={baudInput}>波特率</label>
          <div className="serial-baud">
            <input id={baudInput} className="input" type="text" inputMode="numeric" value={form.baudRate}
              aria-invalid={baudRate === null}
              onKeyDown={event => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  const presets = event.currentTarget.nextElementSibling as HTMLSelectElement;
                  presets.focus();
                  presets.showPicker?.();
                }
              }}
              onChange={event => changeSettings({ ...settings, baudRate: event.target.value })} />
            <select className="select" aria-label="常用波特率"
              value={baudPresets.some(rate => String(rate) === form.baudRate) ? form.baudRate : ""}
              onChange={event => changeSettings({ ...settings, baudRate: event.target.value })}>
              <option value="" hidden />
              {baudPresets.map(rate => <option value={rate} key={rate}>{rate}</option>)}
            </select>
          </div>
        </div>
        <label>数据位
          <select className="select" value={form.dataBits}
            onChange={event => changeSettings({ ...settings, dataBits: Number(event.target.value) as DataBits })}>
            {[5, 6, 7, 8].map(bits => <option key={bits} value={bits}>{bits}</option>)}
          </select>
        </label>
        <label>停止位
          <select className="select" value={form.stopBits}
            onChange={event => changeSettings({ ...settings, stopBits: Number(event.target.value) as StopBits })}>
            <option value={1}>1</option><option value={2}>2</option>
          </select>
        </label>
        <label>校验
          <select className="select" value={form.parity}
            onChange={event => changeSettings({ ...settings, parity: event.target.value as Parity })}>
            <option value="none">无</option><option value="odd">奇</option><option value="even">偶</option>
          </select>
        </label>
        <label>流控
          <select className="select" title={flowControlLabel(form.flowControl, platform)} value={form.flowControl}
            onChange={event => changeSettings({ ...settings, flowControl: event.target.value as FlowControl })}>
            {(["none", "hardware", "software"] as const).map(flow =>
              <option value={flow} key={flow}>{flowControlLabel(flow, platform)}</option>)}
          </select>
        </label>
        {platform === "windows" && form.flowControl === "hardware" &&
          <p className="serial-muted">CTS 控制发送，RTS 常有效</p>}
        {!locked && invalidConfig && <p className="serial-alert" role="status">{invalidConfig}</p>}
      </fieldset>
    </OverlayScrollArea>

    <div className="serial-connection">
      <div className="serial-session-state" data-phase={phase} role="status">{sessionLabel}</div>
      {config && platform && <p className="serial-summary" title={lineSummary(config, platform)}>
        {lineSummary(config, platform)}
      </p>}
      {(error || fault) && <p className="serial-alert serial-connection-error" role="alert">{error || fault}</p>}
      {locked ? <button type="button" className="btn"
        disabled={phase === "closing" || pending.has("close") || status?.sessionId == null}
        onClick={() => status?.sessionId && onClose(status.sessionId)}>
        {phase === "opening" ? "取消打开" : phase === "closing" ? "正在关闭" : "关闭"}
      </button> : <button type="button" className="btn serial-action" disabled={!canOpen}
        onClick={() => selected && baudRate !== null && onOpen({ ...form, baudRate, port: selected })}>
        {pending.has("open") ? "正在提交打开" : "打开"}
      </button>}
    </div>
  </aside>;
}

const rowHeight = 26;
const estimateRow = () => rowHeight;

function recordBody(line: SerialLine, display: DebugFormat): string {
  if (line.direction === "SYS") return line.event
    ? [SYS_LABELS[line.event], line.note].filter(Boolean).join(" · ") : line.note ?? "";
  if (display === "text") return line.preview.text + (line.preview.clipped ? "…" : "");
  return formatHex(line.bytes.subarray(0, 64)) + (line.bytes.length > 64 ? " …" : "");
}

function SerialRecordTable({ visible, snapshot, monitor }: {
  visible: boolean; snapshot: Snapshot; monitor: Monitor;
}) {
  const { status, transcript, paused, clearing, clearError, readError } = snapshot;
  const { rows, revision } = transcript;
  const [display, setDisplay] = useState<DebugFormat>("hex");
  const [detail, setDetail] = useState<{ seq: U64; revision: number } | null>(null);
  const detailRow = detail?.revision === revision ? rows.find(row => row.seq === detail.seq) : undefined;
  const detailData = detailRow?.bytes;
  const detailBytes = useMemo(() => detailData ? Array.from(detailData) : [], [detailData]);
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastRevision = useRef(revision);
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => viewport.current, estimateSize: estimateRow,
    getItemKey: index => rows[index].seq, overscan: 6, enabled: visible,
  });

  useLayoutEffect(() => {
    const element = viewport.current;
    if (lastRevision.current !== revision) {
      following.current = true;
      lastRevision.current = revision;
    }
    if (visible && following.current && element) element.scrollTop = element.scrollHeight;
  }, [rows, revision, visible]);

  useEffect(() => {
    if (detail && (!visible || !detailRow)) setDetail(null);
  }, [detail, detailRow, visible]);

  return <section className="serial-records" aria-label="收发记录">
    <header className="screen-head serial-record-toolbar">
      <h2>收发记录</h2>
      <div className="serial-inline-controls">
        <select aria-label="记录显示格式" className="select" value={display}
          onChange={event => setDisplay(event.target.value as DebugFormat)}>
          <option value="hex">HEX</option><option value="text">文本</option>
        </select>
        <button type="button" className="btn btn-slim" onClick={() => monitor.setPaused(!paused)}>
          {paused ? "恢复记录" : "暂停记录"}
        </button>
        <button type="button" className="btn btn-slim" disabled={clearing} onClick={() => void monitor.clear()}>
          {clearing ? "正在清屏" : "清屏"}
        </button>
      </div>
    </header>
    <div className="serial-counts" aria-label="会话累计计数">
      <span>RX <b>{status?.rxCount ?? "0"}</b> 条 · <b>{status?.rxBytes ?? "0"}</b> 字节</span>
      <span>TX <b>{status?.txCount ?? "0"}</b> 条 · <b>{status?.txBytes ?? "0"}</b> 字节</span>
      {paused && <span role="status">记录已暂停</span>}
      {transcript.gap !== "0" && <span className="serial-gap" role="status">记录覆盖缺口 · 跳过 {transcript.gap} 条</span>}
    </div>
    {(readError || clearError) && <p className="serial-alert serial-record-error" role="alert">
      {clearError ? "清屏失败 · " + clearError : readError}
    </p>}
    <div className="serial-table" role="table" aria-label="串口记录" aria-rowcount={rows.length + 1}>
      <div className="serial-record-columns" role="row" aria-rowindex={1}>
        {["时间", "方向", "端口", "长度", "正文"].map(label => <span role="columnheader" key={label}>{label}</span>)}
      </div>
      <OverlayScrollArea className="serial-record-scroll" label="串口记录滚动区" ref={viewport}
        onBrowseHistory={() => { following.current = false; }}
        onScroll={event => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          following.current = scrollHeight - scrollTop - clientHeight < rowHeight;
        }}>
        {rows.length === 0 && <p className="serial-empty">暂无串口记录</p>}
        <div className="serial-record-rows" role="rowgroup" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map(item => {
            const line = rows[item.index];
            const body = recordBody(line, display);
            return <div className="serial-record-row" key={item.key} role="row" aria-rowindex={item.index + 2}
              data-direction={line.direction} data-seq={line.seq}
              style={{ height: item.size, transform: "translateY(" + item.start + "px)" }}>
              <time role="cell">{formatClock(line.atMs)}</time>
              <b role="cell" title={line.origin === "manual" ? "单次发送" : line.origin === "repeat" ? "定时发送" : undefined}>
                {line.direction}
              </b>
              <span role="cell" className="serial-record-port" title={line.portName}>{line.portName}</span>
              <span role="cell" className="serial-record-length">{line.byteLength} B</span>
              <div role="cell" className="serial-record-content">
                {line.direction === "SYS" ? <span title={body}>{body}</span>
                  : <button type="button" className="serial-record-bytes" title={body || "查看完整字节"}
                    aria-label={"查看 " + line.direction + " 完整字节，" + line.portName + "，第 " + line.seq + " 条"}
                    onClick={() => setDetail({ seq: line.seq, revision })}>{body || "…"}</button>}
              </div>
            </div>;
          })}
        </div>
      </OverlayScrollArea>
    </div>
    {visible && detailRow && <AppDialog label="串口记录详情"
      title={detailRow.direction + " · " + detailRow.byteLength + " B"}
      subtitle={detailRow.portName + " · " + formatClock(detailRow.atMs)}
      onClose={() => setDetail(null)}>
      <ByteGrid bytes={detailBytes} />
    </AppDialog>}
  </section>;
}

function SerialComposer({ status, target, dataBits, pending, feedback, onSend, onStart, onStop }: {
  status: SerialStatus | null; target: string; dataBits: DataBits; pending: ReadonlySet<Action>;
  feedback: Feedback | null;
  onSend: (data: number[]) => void;
  onStart: (data: number[], intervalMs: number) => void;
  onStop: (repeatId: U64) => void;
}) {
  const [content, setContent] = useState("");
  const [format, setFormat] = useState<DebugFormat>("text");
  const [ending, setEnding] = useState<LineEnding>("");
  const [interval, setInterval] = useState("1000");
  const [draftError, setDraftError] = useState<string | null>(null);
  const preview = useMemo(() => previewSerialPayload(content, format, ending, dataBits), [content, format, ending, dataBits]);
  const intervalMs = parseInteger(interval, MIN_REPEAT_MS, MAX_REPEAT_MS);
  const open = status?.phase === "open";
  const repeating = status?.repeat;
  const stopping = repeating?.state === "stopping" || pending.has("stopRepeat");
  const invalid = preview.error !== null || draftError !== null;
  const lastError = open && status.lastError ? serialErrorText(status.lastError) : null;

  return <section className="serial-composer" aria-label="发送串口数据">
    <header className="screen-head serial-composer-toolbar">
      <h2>发送</h2>
      <div className="serial-inline-controls">
        <label>格式 <select className="select" value={format}
          onChange={event => setFormat(event.target.value as DebugFormat)}>
          <option value="text">文本</option><option value="hex">HEX</option>
        </select></label>
        <label>行尾 <select className="select" value={format === "hex" ? "" : ending} disabled={format === "hex"}
          onChange={event => setEnding(event.target.value as LineEnding)}>
          {lineEndings.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
      </div>
    </header>
    <div className="serial-compose-body">
      <textarea className="input" aria-label="发送内容" value={content}
        placeholder={format === "hex" ? "例如 00 0A FF" : "输入要发送的 UTF-8 文本"}
        onChange={event => {
          const next = event.target.value;
          if (next.length > MAX_DRAFT_UNITS) {
            setDraftError("草稿最多 16384 个 UTF-16 码元，整次输入已拒绝");
            return;
          }
          setContent(next);
          setDraftError(null);
        }} />
      <section className="serial-preview" aria-label="发送预览">
        <div className="serial-preview-meta">
          <strong>发送预览</strong>
          <span className="serial-preview-target" title={target || undefined}>{target || "未选择端口"}</span>
          <span>{preview.data.length} 字节</span>
          <span>行尾 {endingLabel(preview.ending)}</span>
        </div>
        {preview.hex && <div className="serial-preview-data">
          <code>{preview.hex}</code>
          {preview.omitted > 0 && <span>… 省略 {preview.omitted} 字节</span>}
        </div>}
        {(draftError || preview.error) && <p className={draftError || content || ending ? "serial-alert" : "serial-muted"}
          role="status">{draftError || preview.error}</p>}
      </section>
    </div>
    <footer className="serial-composer-footer">
      <div className="serial-send-actions">
        <button type="button" className="btn serial-action" disabled={!open || invalid || pending.has("send")}
          onClick={() => onSend(preview.data)}>{pending.has("send") ? "发送中" : "发送"}</button>
        <label className="serial-interval">定时间隔
          <input type="text" inputMode="numeric" className="input" value={interval} aria-invalid={intervalMs === null}
            onChange={event => setInterval(event.target.value)} />
          <span>ms</span>
        </label>
        {repeating ? <button type="button" className="btn" disabled={!open || stopping}
          onClick={() => onStop(repeating.repeatId)}>{stopping ? "定时停止中" : "停止定时"}</button>
          : <button type="button" className="btn"
            disabled={!open || invalid || intervalMs === null || pending.has("startRepeat")}
            onClick={() => intervalMs !== null && onStart(preview.data, intervalMs)}>启动定时</button>}
        {repeating && <span className="serial-repeat" role="status">
          {repeating.state === "stopping" ? "定时停止中" : "定时发送中"} · {repeating.byteLength} 字节 / {repeating.intervalMs} ms
        </span>}
        {intervalMs === null && <span className="serial-alert" role="status">定时间隔须为 50 至 3600000 ms</span>}
      </div>
      {(feedback || lastError) && <p className={feedback && !feedback.error ? "serial-muted" : "serial-alert"}
        role={feedback && !feedback.error ? "status" : "alert"}>{feedback?.message ?? lastError}</p>}
    </footer>
  </section>;
}

export default function SerialDebugView({ visible, onActivityChange }: {
  visible: boolean;
  onActivityChange: (label: string | null) => void;
}) {
  const [monitor] = useState(() => createSerialMonitor());
  const snapshot = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const { status, selected } = snapshot;
  const activity = serialActivity(status);
  const previousActivity = useRef<string | null>(null);
  const [settings, setSettings] = useState<LineSettings>({
    baudRate: "115200", dataBits: 8, stopBits: 1, parity: "none", flowControl: "none",
  });
  const active = status?.phase === "opening" || status?.phase === "open" || status?.phase === "closing";
  const activeConfig = active ? status.config : null;
  const pendingActions = useRef(new Set<Action>());
  const [pending, setPending] = useState<ReadonlySet<Action>>(new Set());
  const [lineError, setLineError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  useLayoutEffect(() => {
    const sync = () => monitor.setEnvironment(visible, document.visibilityState !== "hidden");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      monitor.setEnvironment(false, false);
    };
  }, [monitor, visible]);

  useEffect(() => {
    if (activity !== previousActivity.current) {
      previousActivity.current = activity;
      onActivityChange(activity);
    }
  }, [activity, onActivityChange]);

  async function perform(action: Action, operation: () => Promise<SerialStatus | WriteReceipt>) {
    if (pendingActions.current.has(action)) return;
    const openingOrClosing = action === "open" || action === "close";
    pendingActions.current.add(action);
    setPending(new Set(pendingActions.current));
    if (openingOrClosing) setLineError(null);
    setFeedback(null);
    const epoch = monitor.statusEpoch();
    const sessionId = monitor.snapshot().status?.sessionId;
    try {
      const result = await operation();
      if (epoch !== monitor.statusEpoch()) return;
      if ("latestSeq" in result) monitor.adoptStatus(result, epoch);
      else if (monitor.snapshot().status?.sessionId === result.sessionId) {
        setFeedback({ message: "驱动已确认 " + result.written + " 字节", error: false });
      }
    } catch (error) {
      if (epoch !== monitor.statusEpoch()) return;
      if (action === "open" || monitor.snapshot().status?.sessionId === sessionId) {
        const message = serialErrorText(error);
        if (openingOrClosing) setLineError(message);
        else setFeedback({ message, error: true });
      }
      if (!isSerialError(error) || error.code === "stale" || error.code === "notOpen") monitor.refreshStatus();
    } finally {
      pendingActions.current.delete(action);
      setPending(new Set(pendingActions.current));
    }
  }

  const portName = activeConfig?.port.portName ?? selected?.portName ?? "";
  const sessionId = status?.sessionId;
  return <section className="serial-debug" aria-label="串口调试" hidden={!visible}>
    <SerialLineControls snapshot={snapshot} monitor={monitor} settings={settings} changeSettings={setSettings}
      pending={pending} error={lineError}
      onOpen={config => void perform("open", () => serialApi.open(sessionId ?? null, config))}
      onClose={id => void perform("close", () => serialApi.close(id))} />
    <SerialRecordTable visible={visible} snapshot={snapshot} monitor={monitor} />
    <SerialComposer status={status} target={portName} dataBits={activeConfig?.dataBits ?? settings.dataBits}
      pending={pending} feedback={feedback}
      onSend={data => sessionId && void perform("send", () => serialApi.send({ sessionId, data }))}
      onStart={(data, intervalMs) => sessionId && void perform("startRepeat",
        () => serialApi.startRepeat({ sessionId, data, intervalMs }))}
      onStop={repeatId => sessionId && void perform("stopRepeat", () => serialApi.stopRepeat(sessionId, repeatId))} />
  </section>;
}
