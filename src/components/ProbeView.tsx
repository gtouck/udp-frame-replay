import type { PortFilter } from "./PortConflict";
import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./probe.css";
import LanScan from "./LanScan";
import LocalPorts from "./LocalPorts";
import AppDialog from "./AppDialog";

const statuses = {
  reply: "收到应答", connected: "连接成功", refused: "连接被拒绝",
  timeout: "超时", noReply: "未收到应答", error: "探测失败",
};
type Outcome = { status: keyof typeof statuses; ms: number | null; detail: string };
type Entry = Outcome & { time: number; target: string; protocol: string };
const latency = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export default function ProbeView({visible, portFilter}: {visible: boolean; portFilter?: PortFilter}) {
  const [tab,setTab] = useState<"lan"|"ports">("lan");
  const [detail,setDetail] = useState(false);
  const [mode,setMode] = useState<"icmp" | "tcp">("icmp");
  const [ip,setIp] = useState("127.0.0.1");
  const [port,setPort] = useState("9000");
  const [timeout,setTimeoutMs] = useState("3500");
  const [busy,setBusy] = useState(false);
  const [rows,setRows] = useState<Entry[]>([]);
  useEffect(() => {
    if (portFilter) { setTab("ports"); setDetail(false); }
  }, [portFilter]);
  const isTcp = mode === "tcp";

  async function run(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const host = ip.trim();
    const target = isTcp ? (host.includes(":") ? "["+host+"]" : host)+":"+port : host;
    setBusy(true);
    let outcome: Outcome;
    try {
      outcome = await invoke<Outcome>("probe_target", { ip:host, port:isTcp ? Number(port) : null, timeoutMs:Number(timeout) });
    } catch(e) {
      outcome = { status:"error", ms:null, detail:String(e) };
    } finally {setBusy(false);}
    const entry = {...outcome, time:Date.now(), target, protocol:isTcp ? "TCP" : "ICMP"};
    setRows(previous => [entry,...previous].slice(0,100));
  }

  return <main className="probe-view" hidden={!visible}>
    <nav className="diagnostic-tabs" aria-label="诊断工具"><div className="segments segments-inline">
      <button className="segment" aria-pressed={tab==="lan"} onClick={()=>setTab("lan")}>IP 扫描</button>
      <button className="segment" aria-pressed={tab==="ports"} onClick={()=>setTab("ports")}>本机端口</button>
    </div>{tab==="lan" && <button className="btn btn-slim" onClick={()=>setDetail(true)}>单地址连通性</button>}</nav>
    <div className="diagnostic-pane" hidden={tab!=="lan"}><LanScan visible={visible && tab==="lan"} inspect={addr=>{setIp(addr);setDetail(true);}}/></div>
    <div className="diagnostic-pane" hidden={tab!=="ports"}><LocalPorts portFilter={portFilter} visible={visible && tab==="ports"}/></div>
    {visible && detail && <AppDialog className="diagnostic-detail" title="单地址连通性" label="单地址连通性" onClose={()=>setDetail(false)}>
    <form className="probe-form" onSubmit={run}>
      <fieldset disabled={busy}>
        <legend>探测设置</legend>
        <div className="segments segments-inline">
          <button type="button" className="segment" aria-pressed={!isTcp} onClick={()=>setMode("icmp")}>Ping</button>
          <button type="button" className="segment" aria-pressed={isTcp} onClick={()=>setMode("tcp")}>TCP 连接</button>
        </div>
        <label>目标 IP<input className="input" required value={ip} onChange={e=>setIp(e.target.value)} spellCheck={false}/></label>
        {isTcp && <label>TCP 端口<input className="input" type="number" min="1" max="65535" required value={port} onChange={e=>setPort(e.target.value)}/></label>}
        <label>超时（ms）<input className="input" type="number" min="100" max="10000" required value={timeout} onChange={e=>setTimeoutMs(e.target.value)}/></label>
        <button className="btn" data-primary="true">{busy ? "探测中…" : "开始探测"}</button>
      </fieldset>
    </form>
    <section className="probe-records">
      <header className="screen-head"><strong>最近探测</strong>
        <button className="btn btn-slim" disabled={!rows.length} onClick={()=>setRows([])}>清空</button></header>
      <div className="probe-scroll"><table>
        <thead><tr>{["时间","协议","目标","结果","时延","详情"].map(name=><th key={name}>{name}</th>)}</tr></thead>
        <tbody>{rows.map((row,i)=><tr key={row.time+":"+i}>
          <td>{new Date(row.time).toLocaleTimeString("zh-CN",{hour12:false})}</td><td>{row.protocol}</td>
          <td>{row.target}</td><td data-success={row.status==="reply" || row.status==="connected"}>{statuses[row.status]}</td>
          <td>{row.ms === null ? "—" : row.ms === 0 ? "<1 ms" : latency.format(row.ms)+" ms"}</td><td>{row.detail}</td>
        </tr>)}</tbody>
      </table>{!rows.length && <p>输入目标 IP 并开始探测，结果会显示在这里。</p>}</div>
    </section></AppDialog>}
  </main>;
}
