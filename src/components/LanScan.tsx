import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Adapter = {name:string; ip:string; cidr:string};
type Plan = {first:number; last:number};
type Host = {ip:string; mac:string; evidence:string; at:number};
type Scan = {plan:Plan; count:number; hits:Map<string,Host>};
const pageSize = 64;
const ipText = (n:number) => [24,16,8,0].map(k=>(n>>>k)&255).join(".");

export default function LanScan({visible,inspect}:{visible:boolean;inspect:(ip:string)=>void}) {
  const [adapters,setAdapters]=useState<Adapter[]>([]);
  const [ip,setIp]=useState("");
  const [cidr,setCidr]=useState("");
  const [state,setState]=useState<Scan>();
  const [phase,setPhase]=useState("待扫描");
  const [busy,setBusy]=useState(false);
  const stop=useRef(false);
  const [error,setError]=useState("");
  const [all,setAll]=useState(false);
  const [page,setPage]=useState(0);
  const [revision,refresh]=useState(0);
  const initialized=useRef(false);
  function choose(nic?:Adapter){
    setIp(nic?.ip ?? "");setCidr(nic?.ip.startsWith("127.") ? nic.ip+"/32" : nic?.cidr ?? "");
    setState(undefined);setPage(0);setPhase("待扫描");setError("");
  }
  useEffect(()=>{
    if(!visible || initialized.current)return;
    let live=true;
    invoke<Adapter[]>("scan_adapters").then(list=>{
      if(live){setAdapters(list);choose(list[0]);initialized.current=true;}
    }).catch(e=>{if(live)setError(String(e));});
    return ()=>{live=false;};
  },[visible,revision]);
  useEffect(()=>()=>{stop.current=true;},[]);
  async function run(){
    if(busy)return;
    setError("");setBusy(true);stop.current=false;
    try{
      const plan=await invoke<Plan>("scan_plan",{ip,cidr});
      setPage(0);setState({plan,count:0,hits:new Map()});setPhase("扫描中");
      for(let first=plan.first;first<=plan.last && !stop.current;first+=16){
        const batch=await invoke<Host[]>("scan_batch",{ip,cidr,first});
        const count=Math.min(first+16,plan.last+1)-plan.first;
        setState(prev=>{
          const hits=batch.length ? new Map(prev?.hits) : prev!.hits;
          for(const hit of batch)hits.set(hit.ip,hit);
          return {plan,count,hits};
        });
      }
      setPhase(stop.current?"已停止":"已完成");
    }catch(e){setError(String(e));setPhase("扫描中断");}finally{setBusy(false);}
  }
  const total=state ? state.plan.last-state.plan.first+1 : 0;
  const length=all ? total : state?.hits.size ?? 0;
  const start=page*pageSize;
  const listed=all && state ? Array.from({length:Math.max(0,Math.min(pageSize,total-start))},(_,i)=>ipText(state.plan.first+start+i))
    : Array.from(state?.hits.keys() ?? []).slice(start,start+pageSize);
  return <>
    <form className="probe-form" onSubmit={e=>{e.preventDefault();void run();}}>
      <fieldset disabled={busy}><legend>扫描范围</legend>
        <label>本地网卡<select className="select" value={ip} onChange={e=>choose(adapters.find(n=>n.ip===e.target.value))}>
          {adapters.map(n=><option key={n.name+n.ip} value={n.ip}>{n.name} · {n.ip}</option>)}
        </select></label>
        <button type="button" className="btn" onClick={()=>{initialized.current=false;refresh(n=>n+1);}}>刷新网卡</button>
        <label>IPv4 网段<input className="input" required value={cidr} onChange={e=>{setCidr(e.target.value);setState(undefined);setPhase("待扫描");setPage(0);}}/></label>
        <button className="btn" data-primary="true" disabled={!ip}>开始扫描</button>
      </fieldset>
      {busy && <button className="btn" type="button" disabled={phase==="正在停止"} onClick={()=>{stop.current=true;setPhase("正在停止");}}>停止扫描</button>}
      {error && <p role="alert">{error}</p>}
    </form>
    <section className="probe-records"><header className="screen-head"><strong>IP 占用情况</strong>
      <div className="segments segments-inline">{["仅看已发现","全部地址"].map((s,i)=><button key={s} className="segment" aria-pressed={all===Boolean(i)} onClick={()=>{setAll(Boolean(i));setPage(0);}}>{s}</button>)}</div>
    </header><div className="diagnostic-summary">{phase}{state && ` · 已检查 ${state.count.toLocaleString()} / ${total.toLocaleString()} · 已发现 ${state.hits.size.toLocaleString()}`}</div>
    <div className="probe-scroll"><table><thead><tr>{["IP 地址","状态","MAC 地址","发现依据","发现时间"].map(s=><th key={s}>{s}</th>)}</tr></thead>
      <tbody>{listed.map((addr,i)=>{const h=state?.hits.get(addr);return <tr key={addr}><td><button className="rx-link" title="查看单个地址的连通性" onClick={()=>inspect(addr)}>{addr}</button></td>
        <td>{h ? h.evidence==="邻居缓存"?"有缓存记录":"已占用" : start+i<(state?.count ?? 0)?"未发现":"待扫描"}</td><td>{h?.mac||"—"}</td><td>{h?.evidence||"—"}</td>
        <td>{h ? new Date(h.at).toLocaleTimeString("zh-CN",{hour12:false}) : "—"}</td></tr>;})}</tbody></table>
      {!listed.length && <p>{state?"暂无已发现的设备":"选择网卡和网段后开始扫描。"}</p>}</div>
      <footer className="diagnostic-summary"><span>未发现的地址仍可能被离线或未应答的设备使用。</span>
        {length>pageSize && <div><button className="btn btn-slim" disabled={!page} onClick={()=>setPage(page-1)}>上一页</button> {page+1} / {Math.ceil(length/pageSize)} <button className="btn btn-slim" disabled={start+pageSize>=length} onClick={()=>setPage(page+1)}>下一页</button></div>}
      </footer></section>
  </>;
}
