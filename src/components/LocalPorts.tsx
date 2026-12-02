import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

import type { PortFilter } from "./PortConflict";

type Port = {protocol:string;address:string;port:number;remote:string;state:string;pid:number|null;process:string};
const stateLabel:Record<string,string>={LISTEN:"监听",BOUND:"已绑定",ESTAB:"已建立",ESTABLISHED:"已建立"};
export default function LocalPorts({visible,portFilter}:{visible:boolean;portFilter?:PortFilter}){
  const [rows,setRows]=useState<Port[]>([]);
  const [query,setQuery]=useState("");
  const [protocol,setProtocol]=useState("");
  const [connections,setConnections]=useState(false);
  const [exact,setExact]=useState(false);
  useEffect(()=>{
    if (!portFilter) return;
    setQuery(String(portFilter.port)); setProtocol(portFilter.protocol);
    setConnections(portFilter.protocol==="TCP"); setExact(true);
  },[portFilter]);
  const [revision,setRevision]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [at,setAt]=useState(0);
  useEffect(()=>{
    if(!visible)return;
    let active=true;setBusy(true);setError("");
    invoke<Port[]>("local_ports").then(list=>{if(active){setRows(list);setAt(Date.now());}})
      .catch(e=>{if(active)setError(String(e));}).finally(()=>{if(active)setBusy(false);});
    return ()=>{active=false;};
  },[visible,revision,portFilter]);
  const needle=query.trim().toLowerCase();
  const filtered=rows.filter(r=>(connections || r.protocol==="UDP" || r.state==="LISTEN") && (!protocol || r.protocol===protocol) &&
    (exact ? String(r.port)===needle : !needle || String(r.port)===needle || String(r.pid)===needle || r.process.toLowerCase().includes(needle) || r.address===needle));
  return <>
    <div className="probe-form"><fieldset><legend>端口筛选</legend>
      <label>端口、PID 或进程名<input className="input" value={query} onChange={e=>{setExact(false);setQuery(e.target.value);}} placeholder="例如 9000"/></label>
      <label>协议<select className="select" value={protocol} onChange={e=>setProtocol(e.target.value)}><option value="">全部协议</option><option>TCP</option><option>UDP</option></select></label>
      <label className="port-toggle"><input type="checkbox" checked={connections} onChange={e=>setConnections(e.target.checked)}/>包含 TCP 连接</label>
      <button className="btn" disabled={busy} onClick={()=>setRevision(v=>v+1)}>{busy?"读取中…":"刷新端口"}</button>
    </fieldset>{error && <p role="alert">{error}</p>}</div>
    <section className="probe-records"><header className="screen-head"><strong>本机端口</strong><span>{filtered.length} 条{at>0 && " · "+new Date(at).toLocaleTimeString("zh-CN",{hour12:false})}</span></header>
      <div className="probe-scroll"><table><thead><tr>{["协议","本地地址","端口","状态","PID","进程名","对端地址"].map(s=><th key={s}>{s}</th>)}</tr></thead>
      <tbody>{filtered.map((r,i)=><tr key={i}><td>{r.protocol}</td><td>{r.address}</td><td>{r.port}</td><td>{stateLabel[r.state] ?? r.state}</td><td>{r.pid??"—"}</td><td>{r.process||"—"}</td><td>{r.remote||"—"}</td></tr>)}</tbody></table>
      {!filtered.length && <p>{busy?"正在读取系统套接字表…":"没有匹配的端口。"}</p>}</div></section>
  </>;
}
