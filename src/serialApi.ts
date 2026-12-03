import { invoke } from "@tauri-apps/api/core";
import { payload, type DebugFormat } from "./components/debugPayload.ts";

export type U64 = string;
export type SerialPlatform = "windows" | "linux" | "macos";
export type SerialPhase = "closed" | "opening" | "open" | "closing" | "faulted";
export type DataBits = 5 | 6 | 7 | 8;
export type StopBits = 1 | 2;
export type Parity = "none" | "odd" | "even";
export type FlowControl = "none" | "hardware" | "software";
export type LineEnding = "" | "\r" | "\n" | "\r\n";

export interface PortRef {
  portName: string;
  vid: number | null;
  pid: number | null;
  serialNumber: string | null;
}

export interface PortInfo extends PortRef {
  kind: "usb" | "pci" | "bluetooth" | "unknown";
  manufacturer: string | null;
  product: string | null;
}

export interface SerialConfig {
  port: PortRef;
  baudRate: number;
  dataBits: DataBits;
  stopBits: StopBits;
  parity: Parity;
  flowControl: FlowControl;
}

export interface RepeatInfo {
  repeatId: U64;
  state: "running" | "stopping";
  intervalMs: number;
  byteLength: number;
}

export interface SerialStatus {
  platform: SerialPlatform;
  phase: SerialPhase;
  sessionId: U64 | null;
  config: SerialConfig | null;
  repeat: RepeatInfo | null;
  rxBytes: U64;
  txBytes: U64;
  rxCount: U64;
  txCount: U64;
  latestSeq: U64;
  lastError: SerialError | null;
}

export interface WriteReceipt {
  sessionId: U64;
  written: number;
}

export const SYS_LABELS = {
  opening: "正在打开",
  opened: "已打开",
  closing: "正在关闭",
  closed: "已关闭",
  faulted: "串口故障",
  repeatStarted: "已启动定时发送",
  repeatStopping: "定时停止中",
  repeatStopped: "已停止定时发送",
  writeFailed: "发送失败",
} as const;
export type SysEvent = keyof typeof SYS_LABELS;

export interface SerialRecord {
  seq: U64;
  sessionId: U64;
  portName: string;
  atMs: number;
  direction: "RX" | "TX" | "SYS";
  byteLength: number;
  hex: string;
  origin: "manual" | "repeat" | null;
  event: SysEvent | null;
  note: string | null;
}

export interface SerialView {
  status: SerialStatus;
  firstSeq: U64;
  nextAfter: U64;
  gap: U64;
  hasMore: boolean;
  records: SerialRecord[];
}

const errorCodes = [
  "invalidArgument", "unsupportedConfig", "busy", "unavailable", "permissionDenied",
  "disconnected", "notOpen", "stale", "writeTimeout", "canceled", "io",
] as const;
const errorStages = ["list", "open", "read", "write", "repeat", "close", "view"] as const;

export interface SerialError {
  code: typeof errorCodes[number];
  stage: typeof errorStages[number];
  message: string;
  portName: string | null;
  osCode: number | null;
  written: number | null;
  transferUnknown: boolean;
}

export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_DRAFT_UNITS = 16384;
export const MIN_REPEAT_MS = 50;
export const MAX_REPEAT_MS = 3_600_000;
export const SERIAL_LIMITS = {
  maxRecords: 2048,
  maxBytes: 2 * 1024 * 1024,
  pageRecords: 128,
  pageBytes: 64 * 1024,
} as const;

const UINT32_MAX = 0xffffffff;
const UINT64_MAX = 18446744073709551615n;
const TEXT_PREVIEW_LIMIT = 64;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const oneOf = (value: unknown, choices: readonly string[]): boolean =>
  typeof value === "string" && choices.includes(value);

export function isU64(value: unknown): value is U64 {
  return typeof value === "string" && value.length > 0 && value.length <= 20 &&
    !/[^0-9]/.test(value) && (value.length === 1 || value[0] !== "0") &&
    BigInt(value) <= UINT64_MAX;
}

const isId = (value: unknown): value is U64 => isU64(value) && value !== "0";

function isPort(value: unknown): value is PortRef {
  return isObject(value) && typeof value.portName === "string" && value.portName.trim().length > 0 &&
    !value.portName.includes("\0") && (value.vid === null || isWhole(value.vid, 0, 65535)) &&
    (value.pid === null || isWhole(value.pid, 0, 65535)) && isNullableString(value.serialNumber);
}

function isPortInfo(value: unknown): value is PortInfo {
  return isObject(value) && oneOf(value.kind, ["usb", "pci", "bluetooth", "unknown"]) &&
    isNullableString(value.manufacturer) && isNullableString(value.product) && isPort(value);
}

function isConfig(value: unknown): value is SerialConfig {
  return isObject(value) && isPort(value.port) && isWhole(value.baudRate, 1, UINT32_MAX) &&
    isWhole(value.dataBits, 5, 8) && isWhole(value.stopBits, 1, 2) &&
    oneOf(value.parity, ["none", "odd", "even"]) &&
    oneOf(value.flowControl, ["none", "hardware", "software"]);
}

function isRepeat(value: unknown): value is RepeatInfo {
  return isObject(value) && isId(value.repeatId) && oneOf(value.state, ["running", "stopping"]) &&
    isWhole(value.intervalMs, MIN_REPEAT_MS, MAX_REPEAT_MS) && isWhole(value.byteLength, 1, MAX_PAYLOAD_BYTES);
}

export function isSerialError(value: unknown): value is SerialError {
  return isObject(value) && oneOf(value.code, errorCodes) && oneOf(value.stage, errorStages) &&
    typeof value.message === "string" && isNullableString(value.portName) &&
    (value.osCode === null || isWhole(value.osCode, -0x80000000, 0x7fffffff)) &&
    (value.written === null || isWhole(value.written, 0, MAX_PAYLOAD_BYTES)) &&
    typeof value.transferUnknown === "boolean";
}

export function isSerialStatus(value: unknown): value is SerialStatus {
  return isObject(value) && oneOf(value.platform, ["windows", "linux", "macos"]) &&
    oneOf(value.phase, ["closed", "opening", "open", "closing", "faulted"]) &&
    (value.sessionId === null || isId(value.sessionId)) && (value.config === null || isConfig(value.config)) &&
    (value.repeat === null || isRepeat(value.repeat)) && (value.lastError === null || isSerialError(value.lastError)) &&
    isU64(value.rxBytes) && isU64(value.txBytes) && isU64(value.rxCount) &&
    isU64(value.txCount) && isU64(value.latestSeq);
}

function isSerialRecord(value: unknown): value is SerialRecord {
  if (!isObject(value) || !isId(value.seq) || !isId(value.sessionId) ||
    typeof value.portName !== "string" || !isWhole(value.atMs, -8_640_000_000_000_000, 8_640_000_000_000_000) ||
    !isWhole(value.byteLength, 0, MAX_PAYLOAD_BYTES) || typeof value.hex !== "string" ||
    value.hex.length !== value.byteLength * 2 || /[^0-9A-F]/.test(value.hex)) return false;

  if (value.direction === "SYS") {
    return value.byteLength === 0 && value.origin === null && typeof value.event === "string" &&
      Object.prototype.hasOwnProperty.call(SYS_LABELS, value.event) && isNullableString(value.note);
  }
  return value.byteLength > 0 && value.event === null && value.note === null &&
    (value.direction === "RX" && value.origin === null ||
      value.direction === "TX" && oneOf(value.origin, ["manual", "repeat"]));
}

function isSerialView(value: unknown): value is SerialView {
  return isObject(value) && isSerialStatus(value.status) && isU64(value.firstSeq) &&
    isU64(value.nextAfter) && isU64(value.gap) && typeof value.hasMore === "boolean" &&
    Array.isArray(value.records) && value.records.length <= SERIAL_LIMITS.pageRecords &&
    value.records.every(isSerialRecord) &&
    value.records.reduce((size, record) => size + record.byteLength, 0) <= SERIAL_LIMITS.pageBytes;
}

function invalidArgument(stage: SerialError["stage"], message: string): SerialError {
  return { code: "invalidArgument", stage, message, portName: null, osCode: null, written: null, transferUnknown: false };
}

export class SerialIpcError extends Error {
  constructor() {
    super("未取得操作结果");
    this.name = "SerialIpcError";
  }
}

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
type WriteRequest = { sessionId: U64; data: number[] };

export function createSerialApi(call: Invoke = invoke) {
  async function query<T>(command: string, args: Record<string, unknown>, check: (value: unknown) => value is T): Promise<T> {
    try {
      const response = await call(command, args);
      if (!check(response)) throw new SerialIpcError();
      return response;
    } catch (error) {
      if (isSerialError(error) || error instanceof SerialIpcError) throw error;
      throw new SerialIpcError();
    }
  }

  function checkWrite({ sessionId, data }: WriteRequest, stage: "write" | "repeat") {
    if (!isId(sessionId)) throw invalidArgument(stage, "会话号无效");
    if (!Array.isArray(data) || data.length < 1 || data.length > MAX_PAYLOAD_BYTES ||
      data.findIndex(value => !isWhole(value, 0, 255)) !== -1) {
      throw invalidArgument(stage, "发送载荷须为 1 至 4096 个字节");
    }
  }

  return {
    listPorts: () => query("serial_list_ports", {}, (value): value is PortInfo[] =>
      Array.isArray(value) && value.every(isPortInfo)),
    status: () => query("serial_status", {}, isSerialStatus),
    async view(afterSeq: U64) {
      if (!isU64(afterSeq)) throw invalidArgument("view", "游标无效");
      return query("serial_view", { request: { afterSeq } }, isSerialView);
    },
    async open(expectedSessionId: U64 | null, config: SerialConfig) {
      if (expectedSessionId !== null && !isId(expectedSessionId) || !isConfig(config)) {
        throw invalidArgument("open", "会话号或线路参数无效");
      }
      return query("serial_open", { request: { expectedSessionId, config } }, isSerialStatus);
    },
    async close(sessionId: U64) {
      if (!isId(sessionId)) throw invalidArgument("close", "会话号无效");
      return query("serial_close", { request: { sessionId } }, isSerialStatus);
    },
    async send(request: WriteRequest) {
      checkWrite(request, "write");
      return query("serial_send", { request }, (value): value is WriteReceipt =>
        isObject(value) && value.sessionId === request.sessionId && value.written === request.data.length);
    },
    async startRepeat(request: WriteRequest & { intervalMs: number }) {
      checkWrite(request, "repeat");
      if (!isWhole(request.intervalMs, MIN_REPEAT_MS, MAX_REPEAT_MS)) {
        throw invalidArgument("repeat", "定时间隔须为 50 至 3600000 毫秒");
      }
      return query("serial_start_repeat", { request }, isSerialStatus);
    },
    async stopRepeat(sessionId: U64, repeatId: U64) {
      if (!isId(sessionId) || !isId(repeatId)) throw invalidArgument("repeat", "会话号或定时任务号无效");
      return query("serial_stop_repeat", { request: { sessionId, repeatId } }, isSerialStatus);
    },
  };
}

export type SerialApi = ReturnType<typeof createSerialApi>;
export const serialApi = createSerialApi();

export function serialErrorText(error: unknown): string {
  if (!isSerialError(error)) return "未取得操作结果";
  return [
    error.message,
    error.osCode === null ? null : "系统错误 " + error.osCode,
    error.written === null ? null : "驱动已确认 " + error.written + " 字节",
    error.transferUnknown ? "最后一段的传输量未知" : null,
  ].filter(Boolean).join(" · ");
}

export function serialActivity(status: SerialStatus | null): string | null {
  if (!status) return null;
  switch (status.phase) {
    case "closed": return null;
    case "faulted": return "串口故障";
    case "opening": return "正在打开";
    case "closing":
      return status.lastError && status.lastError.code !== "writeTimeout" ? "串口故障" : "正在关闭";
    case "open":
      if (status.repeat?.state === "stopping") return "定时停止中";
      if (status.repeat) return "定时发送中";
      return status.lastError ? "串口发送失败" : "串口已打开";
  }
}

export function flowControlLabel(flowControl: FlowControl, platform: SerialPlatform | undefined): string {
  if (flowControl === "software") return "软件（XON/XOFF）";
  if (flowControl === "hardware") {
    return platform === "windows" ? "硬件（CTS 控制发送，RTS 常有效）" : "硬件（RTS/CTS）";
  }
  return "无流控";
}

export function parseInteger(value: string, min: number, max: number): number | null {
  if (!value || /[^0-9]/.test(value)) return null;
  const number = Number(value);
  return isWhole(number, min, max) ? number : null;
}

export const formatHex = (bytes: ArrayLike<number>): string =>
  Array.from(bytes, byte => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ");

export function previewSerialPayload(content: string, format: DebugFormat, end: LineEnding, dataBits: DataBits) {
  const ending = format === "text" ? end : "";
  const result = (data: number[], error: string | null) => ({
    data, error, ending, hex: formatHex(data.slice(0, 32)), omitted: Math.max(0, data.length - 32),
  });
  if (content.length > MAX_DRAFT_UNITS) return result([], "草稿最多 16384 个 UTF-16 码元");
  try {
    const data = payload(content, format, ending, false);
    if (data.length > MAX_PAYLOAD_BYTES) return result(data, "发送长度须为 1 至 4096 字节");
    if (data.length === 0) return result(data, "请输入内容或附加行尾");
    const maxByte = (1 << dataBits) - 1;
    if (data.some(byte => byte > maxByte)) {
      return result(data, dataBits + " 数据位的最大字节为 " + formatHex([maxByte]));
    }
    return result(data, null);
  } catch (error) {
    return result([], error instanceof Error ? error.message : String(error));
  }
}

export function portRef({ portName, vid, pid, serialNumber }: PortInfo): PortRef {
  return { portName, vid, pid, serialNumber };
}

export function portMatches(selected: PortRef, actual: PortRef): boolean {
  return selected.portName === actual.portName &&
    (selected.vid === null || selected.vid === actual.vid) &&
    (selected.pid === null || selected.pid === actual.pid) &&
    (!selected.serialNumber || selected.serialNumber === actual.serialNumber);
}

const nameOrder = new Intl.Collator("en", { numeric: true });
function sortPorts(ports: PortInfo[]): PortInfo[] {
  const names = new Set<string>();
  return ports.filter(port => {
    if (names.has(port.portName)) return false;
    names.add(port.portName);
    return true;
  }).sort((a, b) => {
    const rank = (name: string) => name.startsWith("/dev/cu.") ? 0 : 1;
    return rank(a.portName) - rank(b.portName) || nameOrder.compare(a.portName, b.portName);
  });
}

interface TextPreview { text: string; codePoints: number; clipped: boolean }

export interface SerialLine extends Omit<SerialRecord, "hex"> {
  bytes: Uint8Array;
  preview: TextPreview;
}

interface SerialTranscript {
  rows: readonly SerialLine[];
  after: U64;
  gap: U64;
  byteCount: number;
  revision: number;
}

const TEXT_CONTROLS: Record<string, string> = { "\r": "␍", "\n": "␊", "\0": "␀" };
const EMPTY_PREVIEW: TextPreview = { text: "", codePoints: 0, clipped: false };
function extendPreview(previous: TextPreview, decoded: string): TextPreview {
  if (!decoded || previous.clipped) return previous;
  let { text, codePoints } = previous;
  for (const char of decoded) {
    if (codePoints === TEXT_PREVIEW_LIMIT) return { text, codePoints, clipped: true };
    text += TEXT_CONTROLS[char] ?? char;
    codePoints++;
  }
  return { text, codePoints, clipped: false };
}

function rawBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = parseInt(hex.slice(2 * index, 2 * index + 2), 16);
  return bytes;
}

function textStreams() {
  const stream = () => ({ decoder: new TextDecoder("utf-8", { ignoreBOM: true }), last: null as U64 | null });
  return { RX: stream(), TX: stream() };
}

export function createSerialTranscript() {
  let streams = textStreams();
  let sessionId: U64 | null = null;
  let current: SerialTranscript = { rows: [], after: "0", gap: "0", byteCount: 0, revision: 0 };

  function finishStreams(rows: SerialLine[]) {
    for (const stream of Object.values(streams)) {
      const trailing = stream.decoder.decode();
      if (!trailing || stream.last === null) continue;
      const index = rows.findIndex(row => row.seq === stream.last);
      if (index >= 0) {
        const row = rows[index];
        rows[index] = { ...row, preview: extendPreview(row.preview, trailing) };
      }
    }
    streams = textStreams();
  }

  function merge(after: U64, page: SerialView): SerialTranscript {
    if (after !== current.after) return current;
    if (!page.records.length) {
      if (page.hasMore || page.nextAfter !== after || page.gap !== "0") throw new SerialIpcError();
      return current;
    }

    // 先确认页的游标和顺序，再推进两个方向的 UTF-8 解码状态。
    let last = BigInt(after);
    const records = page.records.filter(record => {
      const seq = BigInt(record.seq);
      if (seq <= last) return false;
      last = seq;
      return true;
    });
    if (last !== BigInt(page.nextAfter) || last > BigInt(page.status.latestSeq)) throw new SerialIpcError();
    if (!records.length) return current;

    const rows = [...current.rows];
    let byteCount = current.byteCount;
    if (page.gap !== "0") finishStreams(rows);
    for (const { hex, ...record } of records) {
      if (sessionId !== record.sessionId) {
        finishStreams(rows);
        sessionId = record.sessionId;
      }
      const bytes = rawBytes(hex);
      let preview = EMPTY_PREVIEW;
      if (record.direction !== "SYS") {
        const stream = streams[record.direction];
        preview = extendPreview(EMPTY_PREVIEW, stream.decoder.decode(bytes, { stream: true }));
        stream.last = record.seq;
      } else if (record.event === "closed" || record.event === "faulted") {
        finishStreams(rows);
      }
      rows.push({ ...record, bytes, preview });
      byteCount += bytes.length;
    }

    let evicted = 0;
    while (rows.length - evicted > SERIAL_LIMITS.maxRecords || byteCount > SERIAL_LIMITS.maxBytes) {
      byteCount -= rows[evicted++].bytes.length;
    }
    current = {
      rows: evicted ? rows.slice(evicted) : rows,
      after: page.nextAfter,
      gap: (BigInt(current.gap) + BigInt(page.gap)).toString(),
      byteCount,
      revision: current.revision,
    };
    return current;
  }

  return {
    snapshot: () => current,
    merge,
    reset(after: U64 = "0") {
      streams = textStreams();
      sessionId = null;
      current = { rows: [], after, gap: "0", byteCount: 0, revision: current.revision + 1 };
      return current;
    },
  };
}

interface MonitorSnapshot {
  status: SerialStatus | null;
  transcript: SerialTranscript;
  ports: readonly PortInfo[];
  selected: PortRef | null;
  portsReady: boolean;
  listing: boolean;
  listError: string | null;
  selectionNotice: string | null;
  paused: boolean;
  clearing: boolean;
  readError: string | null;
  clearError: string | null;
}

interface PollClock {
  setTimeout: (run: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
}

const systemPollClock: PollClock = {
  setTimeout: (run, delay) => setTimeout(run, delay),
  clearTimeout: timer => clearTimeout(timer),
};

function serialLane() {
  let tail = Promise.resolve();
  return (job: () => Promise<void>) => {
    const next = tail.then(job);
    tail = next.catch(() => {});
    return next;
  };
}

const lanesByApi = new WeakMap<SerialApi, { reads: ReturnType<typeof serialLane>; ports: ReturnType<typeof serialLane> }>();
function lanesFor(api: SerialApi) {
  let lanes = lanesByApi.get(api);
  if (!lanes) {
    lanes = { reads: serialLane(), ports: serialLane() };
    lanesByApi.set(api, lanes);
  }
  return lanes;
}

function pollLoop(
  lane: ReturnType<typeof serialLane>,
  clock: PollClock,
  delay: () => number | null,
  read: (isCurrent: () => boolean) => Promise<void>,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let busy = false;

  function schedule(wait: number) {
    if (busy || delay() === null) return;
    const started = generation;
    timer = clock.setTimeout(() => {
      timer = null;
      busy = true;
      const isCurrent = () => started === generation;
      void lane(async () => {
        if (isCurrent()) await read(isCurrent);
      }).finally(() => {
        busy = false;
        const next = delay();
        if (next !== null) schedule(isCurrent() ? next : 0);
      });
    }, wait);
  }

  return {
    restart(wait = 0) {
      generation++;
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      // 请求结束后才轮到新代次，频繁切换也只等待当前这一项。
      schedule(wait);
    },
  };
}

export function createSerialMonitor(api: SerialApi = serialApi, clock: PollClock = systemPollClock) {
  const lanes = lanesFor(api);
  const transcript = createSerialTranscript();
  const listeners = new Set<() => void>();
  let current: MonitorSnapshot = {
    status: null, transcript: transcript.snapshot(), ports: [], selected: null, portsReady: false, listing: false,
    listError: null, selectionNotice: null, paused: false, clearing: false, readError: null, clearError: null,
  };
  let visible = false;
  let documentVisible = false;
  let statusEpoch = 0;
  let clearRequest: symbol | null = null;
  const activePage = () => visible && documentVisible;
  const readingRecords = () => activePage() && !current.paused;

  function publish(patch: Partial<MonitorSnapshot>) {
    if ((Object.keys(patch) as (keyof MonitorSnapshot)[]).every(key => Object.is(patch[key], current[key]))) return;
    current = { ...current, ...patch };
    listeners.forEach(listener => listener());
  }

  function statusPatch(status: SerialStatus, reset = false): Partial<MonitorSnapshot> {
    const previous = current.status;
    if (!reset && previous && BigInt(status.latestSeq) <= BigInt(previous.latestSeq)) return {};
    const error = status.lastError;
    const newFault = error?.code !== previous?.lastError?.code || status.sessionId !== previous?.sessionId;
    const terminalIo = (status.phase === "closing" || status.phase === "faulted") &&
      (error?.stage === "read" || error?.stage === "write" && error.code !== "writeTimeout");
    if (newFault && terminalIo) {
      const reason = error.code === "disconnected" ? "串口已断开" : "串口收发发生故障";
      return { status, selected: null, selectionNotice: reason + "，请重新选择端口后打开" };
    }
    if (newFault && error?.stage === "open" && error.code === "stale") {
      return { status, selected: null, selectionNotice: "端口标识已更改，请重新选择" };
    }
    return { status };
  }

  const recordsPoll = pollLoop(
    lanes.reads, clock,
    () => !documentVisible || current.clearing ? null : readingRecords() ? 250 : 800,
    async isCurrent => {
      try {
        if (!readingRecords()) {
          const status = await api.status();
          if (isCurrent()) publish({ ...statusPatch(status), readError: null });
          return;
        }
        for (let pageNumber = 0; pageNumber < 4 && isCurrent(); pageNumber++) {
          const after = current.transcript.after;
          const page = await api.view(after);
          if (!isCurrent() || after !== current.transcript.after) return;
          const next = transcript.merge(after, page);
          publish({ ...statusPatch(page.status), transcript: next, readError: null });
          if (!page.hasMore || next.after === after) break;
        }
      } catch (error) {
        if (!isCurrent()) return;
        if (isSerialError(error) && error.code === "invalidArgument" && error.stage === "view" &&
          (current.transcript.after !== "0" || current.status !== null)) {
          statusEpoch++;
          publish({ status: null, transcript: transcript.reset(), readError: null });
          recordsPoll.restart();
        } else {
          publish({ readError: serialErrorText(error) });
        }
      }
    },
  );

  const portsPoll = pollLoop(lanes.ports, clock, () => activePage() ? 2000 : null, async isCurrent => {
    publish({ listing: true });
    try {
      const ports = sortPorts(await api.listPorts());
      if (!isCurrent()) return;
      let { selected, selectionNotice } = current;
      if (selected) {
        const actual = ports.find(port => port.portName === selected?.portName);
        if (!actual) {
          selectionNotice = selected.portName + " 已离开端口列表，请重新选择";
          selected = null;
        } else if (!portMatches(selected, actual)) {
          selectionNotice = selected.portName + " 的设备标识已更改，请重新选择";
          selected = null;
        } else {
          selected = portRef(actual);
          selectionNotice = null;
        }
      }
      publish({ ports, selected, selectionNotice, portsReady: true, listing: false, listError: null });
    } catch (error) {
      if (isCurrent()) publish({ listing: false, listError: serialErrorText(error) });
    }
  });

  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setEnvironment(nextVisible: boolean, nextDocumentVisible: boolean) {
      if (visible === nextVisible && documentVisible === nextDocumentVisible) return;
      const previouslyActive = activePage();
      visible = nextVisible;
      documentVisible = nextDocumentVisible;
      if (!activePage()) {
        clearRequest = null;
        publish({ clearing: false, listing: false });
      }
      recordsPoll.restart();
      if (previouslyActive !== activePage()) portsPoll.restart();
    },
    setPaused(paused: boolean) {
      if (paused === current.paused) return;
      publish({ paused });
      recordsPoll.restart();
    },
    refreshStatus: () => recordsPoll.restart(),
    refreshPorts() {
      if (!current.listing) portsPoll.restart();
    },
    selectPort(name: string) {
      const selected = current.ports.find(port => port.portName === name);
      publish({ selected: selected ? portRef(selected) : null, selectionNotice: null });
    },
    statusEpoch: () => statusEpoch,
    adoptStatus(status: SerialStatus, epoch: number) {
      if (epoch === statusEpoch) publish(statusPatch(status));
    },
    clear() {
      if (clearRequest !== null || !activePage()) return Promise.resolve();
      const request = Symbol();
      clearRequest = request;
      publish({ clearing: true, clearError: null });
      recordsPoll.restart();
      return lanes.reads(async () => {
        if (clearRequest !== request) return;
        const knownStatus = current.status;
        try {
          const boundary = await api.status();
          if (clearRequest !== request) return;
          const reset = knownStatus !== null && BigInt(boundary.latestSeq) < BigInt(knownStatus.latestSeq);
          if (reset) statusEpoch++;
          publish({ ...statusPatch(boundary, reset), transcript: transcript.reset(boundary.latestSeq), readError: null });
        } catch (error) {
          if (clearRequest === request) publish({ clearError: serialErrorText(error) });
        } finally {
          if (clearRequest === request) {
            clearRequest = null;
            publish({ clearing: false });
            recordsPoll.restart(current.paused ? 800 : 0);
          }
        }
      });
    },
  };
}
