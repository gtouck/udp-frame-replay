import { PortConflict } from "./PortConflict";
import { invoke } from "@tauri-apps/api/core";
import RateCurve from "./RateCurve";
import LogAnalysis from "./LogAnalysis";
import { save } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import { formatBytes, formatClock, formatCount, networkInterfaces, type InterfaceInfo } from "../api";
import "./receiver.css";
import PreviewPanel from "./PreviewPanel";
import OverlayScrollArea from "./OverlayScrollArea";
import TcpFraming, { initialFraming, type Framing } from "./TcpFraming";
import ReceiverHistory from "./ReceiverHistory";
import PacketDetail, { type FullPacket, type PacketInfo } from "./PacketDetail";

interface Counts { packets: number; bytes: number; lastAt: number; mbps: number }
interface Snapshot {
  running: boolean;
  address: string | null;
  group: string | null;
  framing: Framing | null;
  connections: number;
  peer?: string | null;
  decodeErrors: number;
  interface: string | null;
  error: string | null;
  packets: number;
  bytes: number;
  mbps: number;
  pps: number;
  sources: Record<string, Counts>;
  other: Counts;
  session: number;
  previewEnabled: boolean;
  previewSkipped: number;
  recording: boolean;
  logPath: string | null;
  logged: number;
  logError: string | null;
}

export default function ReceiverView({ visible }: { visible: boolean }) {
  const defaultEndpoint = { ip: "0.0.0.0", port: "9000" };
  const [endpoints, setEndpoints] = useState({ udp: defaultEndpoint, server: defaultEndpoint, client: defaultEndpoint });
  const [role,setRole]=useState("server");
  const [remote,setRemote]=useState("127.0.0.1");
  const [remotePort,setRemotePort]=useState("9000");
  const [protocol, setProtocol] = useState("udp");
  const [framingMode, setFramingMode] = useState<Framing["mode"]>("fixed");
  const [rules, setRules] = useState<Record<Framing["mode"], Framing>>(initialFraming);
  const framing = rules[framingMode];
  function setFraming(rule: Framing) {
    setRules(previous => ({ ...previous, [rule.mode]: rule }));
    setFramingMode(rule.mode);
  }
  const [group, setGroup] = useState("");
  const [preview, setPreview] = useState(false);
  const [logPath, setLogPath] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [detail, setDetail] = useState<FullPacket | null>(null);
  const detailRequest = useRef(0);
  const [interfaces, setInterfaces] = useState<InterfaceInfo[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const client = protocol === "tcp" && role === "client";
  const endpointKey = protocol === "udp" ? "udp" : client ? "client" : "server";
  const {ip, port} = endpoints[endpointKey];
  function updateEndpoint(key: keyof typeof endpoints, patch: Partial<typeof defaultEndpoint>) {
    setEndpoints(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }));
  }
  const knownSession = useRef<number | null>(null);
  const running = snapshot?.running ?? false;

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    networkInterfaces().then((list) => { if (alive) setInterfaces(list); }).catch(() => {});
    async function refresh() {
      const version = revision.current;
      try {
        const next = await invoke<Snapshot>("receiver_status");
        if (alive && version === revision.current) {
          setSnapshot(next);
          setPollError("");
          if (next.running && next.address && knownSession.current !== next.session) {
            knownSession.current = next.session;
            const split = next.address.lastIndexOf(":");
            if(next.peer){
              const colon=next.peer.lastIndexOf(":");
              setRole("client");setRemote(next.peer.slice(0,colon).replace(/^\[|\]$/g,""));setRemotePort(next.peer.slice(colon+1));
            }else{if(next.framing)setRole("server");
            updateEndpoint(next.framing ? "server" : "udp", {
              ip: next.interface || next.address.slice(0, split).replace(/^\[|\]$/g, ""),
              port: next.address.slice(split + 1),
            });}
            setProtocol(next.framing ? "tcp" : "udp");
            if(next.framing) setFraming(next.framing); else setGroup(next.group ?? "");
          }
          if (next.running) {
            setPreview(next.previewEnabled);
            setLogPath(next.recording ? next.logPath : null);
          }
        }
      } catch (e) { if (alive) setPollError(String(e)); }
      if (alive) timer = setTimeout(refresh, 300);
    }
    void refresh();
    return () => { alive = false; clearTimeout(timer); };
  }, [visible]);

  async function toggle() {
    setBusy(true);
    setError("");
    revision.current++;
    try {
      if (running) await invoke("stop_receiver");
      else {
        const number = Number(client ? remotePort : port);
        if(client && !remote.trim()) throw new Error("请输入服务端 IP");
        if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error("端口须为 1 至 65535");
        await invoke("start_receiver", { ip, port: number, peer:client ? remote.trim() : null, group: protocol === "udp" ? group.trim() || null : null, framing: protocol === "tcp" ? framing : null, preview, logPath });
        setSource("");
        setDetail(null);
      }
      const next = await invoke<Snapshot>("receiver_status");
      knownSession.current = next.session;
      setSnapshot(next);
    } catch (e) { setError(String(e)); }
    finally { revision.current++; setBusy(false); }
  }

  async function changeCapture(kind: "preview" | "log", enabled: boolean) {
    setBusy(true);
    setError("");
    revision.current++;
    try {
      if (kind === "preview") {
        if (running) await invoke("receiver_preview", { enabled });
        setPreview(enabled);
      } else {
        const path = enabled ? await save({ title: "选择接收日志（已有文件将追加）",
          defaultPath: `${protocol}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`,
          filters: [{ name: "接收日志", extensions: ["log"] }] }) : null;
        if (enabled && !path) return;
        if (running) await invoke("receiver_recording", { path });
        setLogPath(path);
      }
      if (running) setSnapshot(await invoke<Snapshot>("receiver_status"));
    } catch (e) { setError(String(e)); }
    finally { revision.current++; setBusy(false); }
  }

  async function inspect(p: PacketInfo) {
    const request = ++detailRequest.current;
    try {
      const bytes = await invoke<number[]>("receiver_packet", { session: snapshot?.session, id: p.id });
      if (request === detailRequest.current) { setError(""); setDetail({ ...p, bytes }); }
    } catch (e) { if (request === detailRequest.current) setError(String(e)); }
  }

  const sources = Object.entries(snapshot?.sources ?? {}).sort((a, b) => b[1].packets - a[1].packets);
  const other = "其他来源（超过 256 个）";
  if (snapshot?.other.packets) sources.push([other, snapshot.other]);
  const status = running ? (client ? "已连接" : "监听中") : snapshot?.address ? "已停止" : client ? "待连接" : "待监听";
  const issue = error || pollError || snapshot?.error || snapshot?.logError;
  return <main className="receiver" hidden={!visible}>
    <section className="rx-controls">
      <fieldset disabled={running || busy}>
        <legend>监听设置</legend>
        <label>协议<select className="select rx-protocol" value={protocol} onChange={e=>setProtocol(e.target.value)}><option value="udp">UDP</option><option value="tcp">TCP</option></select></label>
        {protocol==="tcp" && <label>TCP 角色<select className="select rx-protocol" value={role} onChange={e=>setRole(e.target.value)}>
          <option value="client">客户端</option><option value="server">服务端</option></select></label>}
        {client && <label>服务端 IP<input className="input" value={remote} onChange={e=>setRemote(e.target.value)}/></label>}
        <label>本地 IP<select className="select" aria-label="本地 IP" value={ip} onChange={e => updateEndpoint(endpointKey, {ip:e.target.value})}>
          <option value="0.0.0.0">{client ? "自动" : protocol === "udp" && group ? "系统默认组播网卡" : "全部本地 IPv4 地址"}</option>
          {ip !== "0.0.0.0" && !interfaces.some(i => i.ip === ip) && <option value={ip}>{ip}（当前未检测到）</option>}
          {interfaces.map(i => <option key={i.name + i.ip} value={i.ip}>{i.ip} · {i.name}</option>)}
        </select></label>
        <label>{client?"服务端端口":"端口"}<input className="input rx-port" type="number" min="1" max="65535" value={client?remotePort:port} onChange={e => client ? setRemotePort(e.target.value) : updateEndpoint(endpointKey, {port:e.target.value})} /></label>
        {protocol === "udp" && <label>组播地址<input className="input" placeholder="可选" value={group} onChange={e => setGroup(e.target.value)} /></label>}
      </fieldset>
      <div className="rx-capture-actions">
      <button className="btn" data-primary={!running} data-danger={running} disabled={busy || !snapshot} onClick={toggle}>{client ? (running ? "断开连接" : "连接服务端") : (running ? "停止监听" : "开始监听")}</button>
      <label className="rx-check"><input type="checkbox" disabled={busy} checked={preview} onChange={e => void changeCapture("preview", e.target.checked)} />实时预览</label>
      {!!snapshot?.previewSkipped && <small title="预览写入队列已满。这些包已计入接收统计。">预览跳过 {formatCount(snapshot.previewSkipped)} 包</small>}
      <label className="rx-check"><input type="checkbox" disabled={busy} checked={!!logPath} onChange={e => void changeCapture("log", e.target.checked)} />保存文件</label>
      <LogAnalysis recent={snapshot?.logged ? snapshot.logPath : null} />
      </div>
      {protocol === "tcp" && <fieldset className="rx-frame-config" disabled={busy || running}><TcpFraming rule={framing} change={setFraming} selectMode={setFramingMode}/></fieldset>}
      {(logPath || snapshot?.logPath) && <div className="rx-logpath" title={logPath || snapshot?.logPath || ""}>
        {snapshot?.recording ? "正在录制" : logPath && !running ? "录制文件" : "上次录制"} · {logPath || snapshot?.logPath}
        {snapshot?.logPath && ` · 已写入 ${formatCount(snapshot.logged)} ${snapshot.framing ? "帧" : "包"}`}</div>}
      {issue && <p role="alert">{issue} <PortConflict message={issue}/></p>}
    </section>
    <section className="rx-stats">
      {[
        [snapshot?.framing ? "已解码帧" : "已收数据包", formatCount(snapshot?.packets ?? 0)],
        ["载荷速率（Mbps）", Number((snapshot?.mbps ?? 0).toFixed(6)).toString()],
        ["累计载荷字节", formatCount(snapshot?.bytes ?? 0)],
        [snapshot?.framing ? "帧／秒" : "数据包／秒", formatCount(Math.round(snapshot?.pps ?? 0))],
      ].map(([label, value], i) => <div key={label}><span>{label}{i === 1 && <RateCurve direction="receiver" frameUnit={snapshot?.framing ? "帧/秒" : "包/秒"} />}</span><strong>{value}</strong></div>)}
    </section>
    <div className="rx-tables">
      <PreviewPanel title="来源明细" tools={<button className="btn btn-slim" disabled={!source} onClick={() => setSource("")}>全部来源</button>}>
        <OverlayScrollArea className="screen-body rx-scroll" label="来源明细列表"><table>
        <thead><tr><th>来源 IP 和端口</th><th>{snapshot?.framing ? "完整帧" : "数据包"}</th><th>字节</th><th>Mbps</th><th>最近接收</th></tr></thead>
        <tbody>{sources.map(([addr, s]) => <tr key={addr} data-selected={addr === source} onClick={() => setSource(addr)}>
          <td><button className="rx-link" aria-pressed={addr === source} onClick={() => setSource(addr)}>{addr}</button></td>
          <td>{formatCount(s.packets)}</td><td>{formatCount(s.bytes)}</td><td>{Number(s.mbps.toFixed(6))}</td><td>{formatClock(s.lastAt)}</td></tr>)}</tbody>
      </table>{!sources.length && <p className="screen-empty">尚无来源</p>}</OverlayScrollArea></PreviewPanel>
      <ReceiverHistory key={String(snapshot?.session ?? 0) + source} visible={visible} session={snapshot?.session ?? 0} source={source} tick={snapshot} preview={preview} inspect={p=>void inspect(p)} />
    </div>
    <footer className="rx-footer"><b>{status}</b>{snapshot?.framing && `TCP · ${snapshot.connections} 个连接 · 异常 ${snapshot.decodeErrors}`} {snapshot?.peer || snapshot?.address} {snapshot?.group && ` · 组播 ${snapshot.group}`}
      {snapshot?.address && <span>累计接收 {formatBytes(snapshot.bytes)}</span>}</footer>
    {visible && detail && <PacketDetail key={detail.id} packet={detail} close={() => setDetail(null)} />}
  </main>;
}
