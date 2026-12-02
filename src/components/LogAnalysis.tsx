import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import AppDialog from "./AppDialog";
import RateReadout from "./RateReadout";
import PacketDetail, { type FullPacket, type PacketInfo } from "./PacketDetail";
import { formatBytes, formatCount } from "../api";
import "./log-analysis.css";

type Rule = { offset: number; width: number; little: boolean };
type Counts = { bytes: number; packets: number; jumps: number; late: number; repeats: number; short: number };
type View = { start: number; end: number; step: number; bins: Counts[]; sources: string[]; total: Counts;
  missing: string; size: number; read: number; invalid: number; done: boolean; error: string | null };
type Row = PacketInfo & { pos: number; preview: string };
type Page = { rows: Row[]; next: number | null };
const clock = (second: number) => new Date(second * 1000).toLocaleTimeString("zh-CN", { hour12: false });
const stamp = (second: number) => new Date(second * 1000).toLocaleString("zh-CN", { hour12: false });
const number = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 4 });
const hex = (s: string) => s.match(/../g)?.join(" ") ?? "";

function Packets({ id, source, time, revision, anchor }: { id: number; source: string; time: number; revision: number; anchor: number }) {
  const [pages, setPages] = useState([anchor]);
  const [page, setPage] = useState<Page>();
  const [detail, setDetail] = useState<FullPacket>();
  const [error, setError] = useState("");
  const cursor = pages[pages.length - 1];
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => {
    let live = true;
    invoke<Page>("analysis_page", { id, source: source || null, time, cursor }).then(p => {
      if (live) { setPage(p); setError(""); }
    }).catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [id, source, time, cursor, revision]);
  async function inspect(row: Row) {
    const ticket = ++request.current;
    try {
      const bytes = await invoke<number[]>("analysis_packet", { id, pos: row.pos });
      if (ticket === request.current) setDetail({ ...row, bytes });
    } catch (e) { if (ticket === request.current) setError(String(e)); }
  }
  return <>
    <div className="analysis-list-head"><b>{stamp(time)} · 原包</b><div>
      <button className="btn btn-slim" disabled={pages.length === 1} onClick={() => {setPage(undefined); setPages(p => p.slice(0,-1));}}>上一页</button>
      <span>{anchor > 0 ? "从异常包起 · " : ""}第 {pages.length} 页</span>
      <button className="btn btn-slim" disabled={page?.next == null} onClick={() => {if (page?.next != null) {setPages([...pages,page.next]); setPage(undefined);}}}>下一页</button>
    </div></div>
    {error && <p role="alert">{error}</p>}
    <div className="analysis-table"><table><thead><tr><th>接收序号</th><th>时间</th><th>来源</th><th>字节</th><th>载荷 HEX</th></tr></thead>
      <tbody>{page?.rows.map(row => <tr key={row.pos}>
        <td><button className="rx-link" onClick={() => void inspect(row)}>#{row.id}</button></td>
        <td>{clock(Math.floor(row.at / 1000))}.{String(row.at % 1000).padStart(3,"0")}</td>
        <td>{row.source}</td><td>{formatCount(row.length)}</td><td>{hex(row.preview)}{row.length > 24 && " …"}</td>
      </tr>)}</tbody></table>
      {!page?.rows.length && <p>{page ? "该秒没有符合条件的数据包。" : "正在读取数据包…"}</p>}
    </div>
    {detail && <PacketDetail packet={detail} close={() => setDetail(undefined)} />}
  </>;
}

function SecondReadout({id, source, time, bin, revision}: {id:number; source:string; time:number; bin?:Counts; revision:number}) {
  const [exact,setExact]=useState<[number,number]>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    if(bin) return;
    let active=true;
    const timer=setTimeout(()=> {
      invoke<[number,number]>("analysis_second",{id,source:source || null,time})
        .then(value=>{if(active){setExact(value);setError(false);}})
        .catch(()=>{if(active)setError(true);});
    },35);
    return ()=>{active=false;clearTimeout(timer);};
  },[id,source,time,bin,revision]);
  const data=bin ? [bin.bytes,bin.packets] : exact;
  return <RateReadout at={time*1000} mbps={data && data[0]*8e-6} fps={data?.[1]} frameUnit="包/秒" error={error}/>;
}

function Report({ id, sequence }: { id: number; sequence: boolean }) {
  const [source, setSource] = useState("");
  const [view, setView] = useState<View>();
  const [error, setError] = useState("");
  const [time, setTime] = useState<number>();
  const [anchor, setAnchor] = useState(0);
  const [hover, setHover] = useState<number>();
  const [unit, setUnit] = useState<"bytes" | "packets">("bytes");
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const v = await invoke<View>("analysis_view", { id, source: source || null });
        if (!live) return;
        setView(v); setError(v.error ?? "");
        if (!v.done) timer = setTimeout(poll, 600);
      } catch (e) { if (live) setError(String(e)); }
    }
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [id, source]);
  const anomalyRequest = useRef(0);
  useEffect(() => () => { anomalyRequest.current++; }, [id,source]);
  if (!view) return <p role="status">{error || "正在建立时间索引…"}</p>;
  const v = view, t = v.total;
  const second = Math.min(v.end, Math.max(v.start, time ?? v.start));
  const span = v.end - v.start + 1;
  const pointerTime = (el: HTMLElement, clientX: number) => {
    const box = el.getBoundingClientRect();
    return Math.min(v.end,Math.max(v.start,v.start + Math.floor((clientX-box.left)/box.width*span)));
  };
  const displayed = hover ?? second;
  const marker = (displayed-v.start+0.5)/span*100;
  const values = v.bins.map((b,i) => b[unit] * (unit === "bytes" ? 8e-6 : 1) / Math.min(v.step, span - i*v.step));
  const peak = Math.max(0,...values);
  const x = (index: number) => 100 * Math.min(index*v.step,span) / span;
  const y = (n: number) => 96 - 91 * n / (peak || 1);
  const line = values.flatMap((n,i) => [x(i) + "," + y(n), x(i+1) + "," + y(n)]).join(" ");
  const select = (next: number) => { setHover(undefined); setAnchor(0); setTime(Math.min(v.end,Math.max(v.start,next))); };
  async function anomaly() {
    const ticket = ++anomalyRequest.current;
    try {
      const next = await invoke<[number,number] | null>("analysis_anomaly", { id, time:second, source:source || null });
      if (ticket === anomalyRequest.current && next !== null) {setTime(next[0]);setAnchor(next[1]);}
    } catch(e) { if (ticket === anomalyRequest.current) setError(String(e)); }
  }
  return <>
    <div className="analysis-tools"><label>来源 <select aria-label="来源" className="select" value={source} onChange={e => {setAnchor(0);setSource(e.target.value);}}>
      <option value="">全部来源</option>{v.sources.map(s => <option key={s}>{s}</option>)}</select></label>
      <span>{formatCount(t.packets)} 包 · {formatBytes(t.bytes)}</span>
      <span>{v.done ? v.error ? "扫描中断" : "扫描完成" : "扫描中 " + Math.floor(100*v.read/Math.max(1,v.size)) + "%"}</span>
      {!!v.invalid && <span>跳过 {formatCount(v.invalid)} 条无效记录</span>}
    </div>
    {error && <p role="alert">{error}</p>}
    {sequence && <div className="analysis-tools analysis-seq"><strong>序号统计</strong>
      <span>缺号 {v.missing}</span><span>乱序 {t.late}</span><span>重复 {t.repeats}</span><span>字段不足 {t.short}</span>
      <button className="btn btn-slim" disabled={!(t.jumps+t.late+t.repeats+t.short)} onClick={() => void anomaly()}>定位下一异常秒</button></div>}
    {v.sources.length ? <>
      <div className="analysis-tools"><div className="segments segments-inline">
        {(["bytes","packets"] as const).map(key => <button className="segment" key={key} aria-pressed={unit===key} onClick={() => setUnit(key)}>{key==="bytes"?"载荷带宽":"包速"}</button>)}
      </div><span>峰值 {number.format(peak)} {unit==="bytes"?"Mbps":"包/秒"} · 每格 {v.step} 秒</span></div>
      <div className="rate-plot analysis-plot" role="slider" tabIndex={0} aria-label="定位日志时间" aria-valuemin={v.start} aria-valuemax={v.end}
        aria-valuenow={second} aria-valuetext={stamp(second)} onClick={e => select(pointerTime(e.currentTarget,e.clientX))}
        onPointerMove={e=>setHover(pointerTime(e.currentTarget,e.clientX))} onPointerLeave={()=>setHover(undefined)}
        onKeyDown={e => {const next = {ArrowLeft:second-1,ArrowRight:second+1,Home:v.start,End:v.end}[e.key]; if(next!==undefined){e.preventDefault();select(next);}}}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {[5,50,96].map(n => <line key={n} x1="0" x2="100" y1={n} y2={n} />)}
          <polyline points={line}/>
          <line className="rate-guide" x1={marker} x2={marker} y1="0" y2="100"/>
        </svg>
        <i style={{left:marker+"%",top:y(values[Math.floor((displayed-v.start)/v.step)])+"%"}}/>
      </div>
      <div className="rate-axis"><span>{stamp(v.start)}</span><span>{stamp(v.end)}</span></div>
      <SecondReadout key={id+"/"+source+"/"+displayed} id={id} source={source} time={displayed} revision={v.read}
        bin={v.step===1 ? v.bins[displayed-v.start] : undefined}/>
      {anchor > 0 && <button className="btn btn-slim analysis-reset" onClick={()=>setAnchor(0)}>从该秒首包查看</button>}
      <Packets key={[id,source,second,anchor].join("/")} id={id} source={source} time={second} revision={v.read} anchor={anchor}/>
    </> : <p>{v.done ? "文件中没有可分析的接收记录。" : "正在读取首批记录…"}</p>}
  </>;
}

function AnalysisDialog({ path, close }: {path:string; close:()=>void}) {
  const [id,setId]=useState<number>();
  const [rule,setRule]=useState<Rule|null>(null);
  const [offset,setOffset]=useState("0");
  const [width,setWidth]=useState(2);
  const [little,setLittle]=useState(false);
  const [error,setError]=useState("");
  useEffect(() => {
    let live=true, handle:number | undefined;
    const release=(id:number)=>void invoke("analysis_close",{id}).catch(()=>{});
    setId(undefined); setError("");
    invoke<number>("analysis_open",{path,rule}).then(value=>{
      handle=value; if(live)setId(value);else release(value);
    }).catch(e=>{if(live)setError(String(e));});
    return ()=>{live=false;if(handle!==undefined)release(handle);};
  },[path,rule]);
  return <AppDialog label="接收日志分析" title="接收日志分析" subtitle={path} onClose={close} className="analysis-dialog">
    <div className="analysis-body"><details><summary>序号连续性分析{rule && " · 已启用"}</summary>
      <p>按来源分析步长为 1 的载荷序号，支持自然回绕。序号重置或跳过半个编号空间时，需分段解读。</p>
      <div className="analysis-tools"><label>字节偏移 <input className="input" type="number" min="0" value={offset} onChange={e=>setOffset(e.target.value)}/></label>
        <label>宽度 <select className="select" value={width} onChange={e=>setWidth(Number(e.target.value))}>{[1,2,4,8].map(n=><option key={n} value={n}>{n} 字节</option>)}</select></label>
        <label>字节序 <select className="select" value={little?"little":"big"} onChange={e=>setLittle(e.target.value==="little")}><option value="big">大端</option><option value="little">小端</option></select></label>
        <button className="btn btn-slim" disabled={!/^\d+$/.test(offset)||Number(offset)>1048575} onClick={()=>setRule({offset:Number(offset),width,little})}>应用规则</button>
        {rule && <button className="btn btn-slim" onClick={()=>setRule(null)}>关闭规则</button>}
      </div></details>
      {error && <p role="alert">{error}</p>}
      {id !== undefined ? <Report key={id} id={id} sequence={!!rule}/> : !error && <p>正在打开文件…</p>}
    </div>
  </AppDialog>;
}

export default function LogAnalysis({ recent }: { recent?: string | null }) {
  const [path,setPath]=useState("");
  const [error,setError]=useState("");
  async function choose(){
    try {setError("");const p=await open({title:"选择接收日志",filters:[{name:"接收日志",extensions:["log","txt"]}]});if(typeof p==="string")setPath(p);}
    catch(e){setError(String(e));}
  }
  return <><button className="btn" onClick={()=>void choose()}>分析日志</button>
    {recent && <button className="btn" title={recent} onClick={()=>setPath(recent)}>分析本次日志</button>}
    {error && <span role="alert">{error}</span>}
    {path && createPortal(<AnalysisDialog path={path} close={()=>setPath("")}/>, document.body)}</>;
}
