import { memo, useEffect, useMemo, useRef, useState } from "react";
import { formatClock } from "../api";
import { copyText } from "../clipboard";
import OverlayScrollArea from "./OverlayScrollArea";
import "./debug-transcript.css";

type Format = "hex" | "text";
export interface DebugRecord {
  id: number;
  at: number;
  kind: "RX" | "TX" | "SYS" | "FRAME" | "PARTIAL" | "FRAME_ERROR";
  peer: string;
  hex: string;
  note: string;
  connection?: string | number | null;
  connection_id?: number | null;
  connected_at?: number | null;
  local?: string;
  frame?: string | null;
}

export interface DebugTranscriptProps {
  generation: number;
  /** 当前会话记录按 id 升序排列，id 从 1 起连续分配。 */
  lines: readonly DebugRecord[];
  gap: number;
  display?: Format;
  wrap?: boolean;
  metadata?: boolean;
  hideRx?: boolean;
  visible?: boolean;
  onClear: () => void;
  onLoad: (hex: string) => void;
  /** 仅在允许修改 UDP 回复目标时传入。 */
  onSetUdpTarget?: (peer: string) => void;
}

function bytesOf(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const connectionId = (line: DebugRecord) => line.connection ?? line.connection_id;
const connectionKey = (line: DebugRecord) => connectionId(line) == null
  ? (line.peer ? "peer:" + line.peer : "")
  : "connection:" + connectionId(line);
const connectionLabel = (line: DebugRecord) =>
  [line.peer, connectionId(line) == null ? "" : "连接 #" + connectionId(line)].filter(Boolean).join(" · ");
const direction = (kind: DebugRecord["kind"]) =>
  kind === "FRAME" || kind === "PARTIAL" ? "RX" : kind === "FRAME_ERROR" ? "SYS" : kind;
const frameNames: Record<string, string> = {
  datagram: "数据报", stream: "读取块", chunk: "读取块", frame: "完整帧", partial: "残帧",
  FRAME: "完整帧", PARTIAL: "残帧", FRAME_ERROR: "拆帧失败",
};
function frameLabel(line: DebugRecord) {
  if (line.frame) return frameNames[line.frame] ?? line.frame;
  if (line.kind === "RX") return connectionId(line) == null ? "接收数据" : "读取块";
  return frameNames[line.kind];
}

function includesBytes(hex: string, needle: string) {
  const data = hex.toUpperCase();
  let index = data.indexOf(needle);
  while (index >= 0 && index % 2 !== 0) index = data.indexOf(needle, index + 1);
  return index >= 0;
}

const RecordRow = memo(function RecordRow({ line, display, onLoad, onSetUdpTarget }: {
  line: DebugRecord; display: Format;
} & Pick<DebugTranscriptProps, "onLoad" | "onSetUdpTarget">) {
  const packet = direction(line.kind) !== "SYS";
  const content = useMemo(() => display === "text" ? decoder.decode(bytesOf(line.hex))
    : line.hex.replace(/(..)(?=.)/g, "$1 "), [display, line.hex]);
  const [notice, setNotice] = useState("");
  async function copy() {
    try { await copyText(content); setNotice("已复制"); }
    catch (error) { setNotice(String(error)); }
  }
  return <div className="debug-line">
    <time>{formatClock(line.at)}</time>
    <b data-kind={direction(line.kind)}>{direction(line.kind)}</b>
    <span>{connectionLabel(line)}</span>
    {packet && <div className="transcript-row-actions">
      <button className="btn btn-slim" title={display === "hex" ? "复制完整 HEX" : "复制完整文本"} onClick={() => void copy()}>复制</button>
      <button className="btn btn-slim" onClick={() => onLoad(line.hex)}>载入发送区</button>
      {line.kind === "RX" && line.peer && onSetUdpTarget &&
        <button className="btn btn-slim" onClick={() => onSetUdpTarget(line.peer)}>设为回复目标</button>}
      {notice && <small role="status">{notice}</small>}
    </div>}
    <div className="transcript-content">
      {packet && <span>{content || "（空包）"}</span>}
      <span className="transcript-annotation">{[frameLabel(line), line.note].filter(Boolean).join(" · ")}</span>
    </div>
  </div>;
});

function SessionTranscript({ lines, gap, display = "hex", wrap = true, metadata = true, hideRx = false,
  visible = true, onClear, onLoad, onSetUdpTarget }: DebugTranscriptProps) {
  const [frozen, setFrozen] = useState<{ lines: readonly DebugRecord[]; last: number } | null>(null);
  const [connection, setConnection] = useState("");
  const [kind, setKind] = useState("");
  const [format, setFormat] = useState<Format>("hex");
  const [query, setQuery] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastCleared = useRef(0);
  const source = frozen?.lines ?? lines;
  const latest = lines[lines.length - 1]?.id ?? lastCleared.current;
  const connections = useMemo(() => {
    const options = new Map<string, string>();
    for (const line of source) {
      const key = connectionKey(line);
      if (key && !options.has(key)) {
        const at = line.connected_at ?? (line.kind === "SYS" && line.note === "TCP 已连接" ? line.at : null);
        options.set(key, connectionLabel(line) + (at == null ? "" : " · " + formatClock(at)));
      }
    }
    return options;
  }, [source]);
  const needle = format === "hex" ? query.replace(/\s/g, "").toUpperCase() : query;
  const invalid = format === "hex" && !/^(?:[A-F0-9]{2})*$/.test(needle);
  const matchesContent = useMemo(() => {
    const cache = new WeakMap<DebugRecord, boolean>();
    return (line: DebugRecord) => {
      if (!needle) return true;
      if (invalid) return false;
      const cached = cache.get(line);
      if (cached !== undefined) return cached;
      const match = format === "hex" ? includesBytes(line.hex, needle)
        : line.note.includes(needle) || decoder.decode(bytesOf(line.hex)).includes(needle);
      cache.set(line, match);
      return match;
    };
  }, [format, invalid, needle]);
  const filtered = useMemo(() => source.filter(line => {
    if ((hideRx && direction(line.kind) === "RX") || (kind && direction(line.kind) !== kind)) return false;
    if (connection && connectionKey(line) !== connection) return false;
    return matchesContent(line);
  }), [source, kind, hideRx, connection, matchesContent]);

  useEffect(() => {
    if (visible && !frozen && follow.current && viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight;
    }
  }, [filtered, frozen, visible]);

  function togglePause() {
    if (frozen) { follow.current = true; setFrozen(null); }
    else setFrozen({ lines, last: latest });
  }
  function clear() {
    lastCleared.current = latest;
    if (frozen) setFrozen({ lines: [], last: latest });
    setConnection("");
    follow.current = true;
    onClear();
  }

  return <section className="debug-log debug-transcript" id="debug-log" aria-label="通信记录">
    <header className="screen-head transcript-toolbar">
      <strong>通信记录</strong>
      <select className="select transcript-connection" aria-label="按连接筛选" value={connection}
        onChange={e => setConnection(e.target.value)}>
        <option value="">全部连接</option>
        {connection && !connections.has(connection) && <option value={connection}>{connection.slice(connection.indexOf(":") + 1)}（已移出记录）</option>}
        {Array.from(connections, ([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select>
      <select className="select" aria-label="按方向筛选" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">全部方向</option><option>RX</option><option>TX</option><option>SYS</option>
      </select>
      <select className="select" aria-label="搜索格式" value={format} onChange={e => setFormat(e.target.value as Format)}>
        <option value="hex">HEX</option><option value="text">文本</option>
      </select>
      <input className="input transcript-query" type="search" aria-label="搜索通信记录" value={query}
        aria-invalid={invalid} placeholder={format === "hex" ? "搜索 HEX 字节" : "搜索 UTF-8 文本"} onChange={e => setQuery(e.target.value)} />
      <button className="btn btn-slim" aria-pressed={!!frozen} onClick={togglePause}>{frozen ? "恢复显示" : "暂停显示"}</button>
      <button className="btn btn-slim" disabled={!lines.length && !source.length} onClick={clear}>清空记录</button>
    </header>
    {(gap > 0 || frozen) && <div className="transcript-status">
      {gap > 0 && <span>历史记录缺口 {gap} 条（显示缓冲区覆盖）</span>}
      {frozen && <span>已暂停 · 新增 {Math.max(0, latest - frozen.last)} 条</span>}
    </div>}
    <OverlayScrollArea className="transcript-list" label="通信记录列表" ref={viewport} onScroll={event => {
      const element = event.currentTarget;
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
    }}>
      <div className="debug-scroll transcript-rows" data-wrap={wrap} data-meta={metadata}>
        {filtered.map(line => <RecordRow key={line.id} line={line} display={display} onLoad={onLoad} onSetUdpTarget={onSetUdpTarget} />)}
        {!filtered.length && <p>{invalid ? "请输入成对的十六进制字节。" : source.length ? "没有符合筛选条件的记录。" : "暂无通信记录。"}</p>}
      </div>
    </OverlayScrollArea>
  </section>;
}

export default function DebugTranscript(props: DebugTranscriptProps) {
  return <SessionTranscript key={props.generation} {...props} />;
}
