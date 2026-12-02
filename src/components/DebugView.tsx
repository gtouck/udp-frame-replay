import { PortConflict } from "./PortConflict";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatBytes, type ChecksumAlgo } from "../api";
import { save } from "@tauri-apps/plugin-dialog";
import Separator from "../layout/Separator";
import DebugArchive from "./DebugArchive";
import DebugTranscript, { type DebugRecord } from "./DebugTranscript";
import TcpFraming, { initialFraming, type Framing } from "./TcpFraming";
import OverlayScrollArea from "./OverlayScrollArea";
import DebugSendPreview from "./DebugSendPreview";
import { payload } from "./debugPayload";
import "./debug-view.css";

type Mode = "udp" | "client" | "server";
type Format = "text" | "hex";
type Endpoint = { bind:string; localPort:string; host:string; port:string };
type Status = {generation:number;live:boolean;repeat:boolean;recording:boolean;capture_error?:string;responding:boolean;local:string;peers:string[];tx:number;rx:number;first:number;lines:DebugRecord[]; connections:{id:number;peer:string}[]; archiving:boolean;archive_error?:string;gap:number;last:number};
const modes: Record<Mode,string> = {udp:"UDP",client:"TCP 客户端",server:"TCP 服务端"};
const initial: Endpoint = {bind:"0.0.0.0",localPort:"0",host:"127.0.0.1",port:"9000"};
function endpoint(ip:string,port:string,allowZero=false) {
  const n=Number(port);
  if(!/^\d+$/.test(port)||n<(allowZero?0:1)||n>65535) throw Error("端口超出范围");
  const host=ip.trim().replace(/^\[|\]$/g,"");
  if(!host) throw Error("请输入 IP 地址");
  return (host.includes(":")?"["+host+"]":host)+":"+n;
}
type Preset = {text:string;format:Format;end:string;escapes?:boolean;checksum?:ChecksumAlgo|""};
const presetKey="debug-command-presets-v1";
function loadPresets():Preset[]{
  try{const v:unknown=JSON.parse(localStorage.getItem(presetKey)??"[]");
    return Array.isArray(v)?v.filter(p=>p && typeof p.text==="string" && typeof p.end==="string" && ["text","hex"].includes(p.format)).slice(0,24):[];
  }catch{return [];}
}

export default function DebugView({visible}:{visible:boolean}) {
  const [mode,setMode]=useState<Mode>("udp");
  const [configs,setConfigs]=useState<Record<Mode,Endpoint>>({udp:initial,client:initial,server:{...initial,localPort:"9000"}});
  const cfg=configs[mode];
  const change=(field:keyof Endpoint,value:string)=>setConfigs(all=>({...all,[mode]:{...all[mode],[field]:value}}));
  const [interfaces,setInterfaces]=useState<[string,string][]>([]);
  const [interfaceError,setInterfaceError]=useState("");
  const [escapes,setEscapes]=useState(false);
  const [checksum,setChecksum]=useState<ChecksumAlgo|"">("");
  const [capture,setCapture]=useState<string|null>(null);
  const [trigger,setTrigger]=useState("");
  const [response,setResponse]=useState("");
  const [armed,setArmed]=useState(false);
  const [hideRx,setHideRx]=useState(false);
  const [file,setFile]=useState<File>();
  const filePicker=useRef<HTMLInputElement>(null);
  const [chunk,setChunk]=useState("1024");
  const [progress,setProgress]=useState("");
  const cancel=useRef(false);
  const [counterBase,setCounterBase]=useState({tx:0,rx:0});
  const [status,setStatus]=useState<Status>();
  const [lines,setLines]=useState<DebugRecord[]>([]);
  const cursor=useRef({generation:0,after:0});
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [pollError,setPollError]=useState("");
  const [content,setContent]=useState("");
  const [format,setFormat]=useState<Format>("text");
  const [display,setDisplay]=useState<Format>("hex");
  const [end,setEnd]=useState("");
  const [period,setPeriod]=useState("1000");
  const [peer,setPeer]=useState("");
  const [gap,setGap]=useState(0);
  const [framed,setFramed]=useState(false);
  const [frameMode,setFrameMode]=useState<Framing["mode"]>("fixed");
  const [rules,setRules]=useState<Record<Framing["mode"], Framing>>(initialFraming);
  const [presets,setPresets]=useState(loadPresets);
  const [wrap,setWrap]=useState(true);
  const [metadata,setMetadata]=useState(true);
  const [history,setHistory]=useState<Preset[]>([]);
  const [collapsed,setCollapsed]=useState(false);
  const work=useRef<HTMLDivElement>(null);
  const [height,setHeight]=useState(500);
  const [logShare,setLogShare]=useState(0.72);
  useEffect(()=>{
    if(!visible || !work.current)return;
    const area=work.current;
    const measure=()=>setHeight(area.clientHeight);
    measure();
    const observer=new ResizeObserver(measure);observer.observe(area);
    return ()=>observer.disconnect();
  },[visible]);
  const minLog=Math.min(100,height/3);
  const maxLog=Math.max(minLog,height-144);
  const logHeight=Math.round(Math.min(maxLog,Math.max(minLog,height*logShare)));


  const revision=useRef(0);
  const live=status?.live??false;
  const repeat=status?.repeat??false;
  const connections=status?.connections??[];
  const connection=mode==="client" ? connections[0] : connections.find(c=>String(c.id)===peer);
  const destination=connection?.peer??"";

  async function refresh(allowed:()=>boolean=()=>true) {
    const version=++revision.current;
    const next=await invoke<Status>("debug_view",cursor.current);
    if(!allowed() || version!==revision.current)return;
    const reset=cursor.current.generation!==next.generation;
    cursor.current={generation:next.generation,after:next.last};
    setGap(old=>(reset?0:old)+(next.gap??0));
    if(reset || next.lines.length) setLines(old=>(reset?[]:old.filter(l=>l.id>=next.first)).concat(next.lines));
    setStatus(next);setPollError("");
  }
  useEffect(()=>{
    if(!visible)return;
    let active=true;let timer:ReturnType<typeof setTimeout>;
    invoke<[string,string][]>("debug_addresses").then(list=>{if(active){setInterfaces(list);setInterfaceError("");}}).catch(e=>{if(active)setInterfaceError(String(e));});
    async function poll(){
      try{await refresh(()=>active)}catch(e){if(active)setPollError(String(e))}
      if(active)timer=setTimeout(poll,250);
    }
    void poll();
    return ()=>{active=false;clearTimeout(timer);};
  },[visible]);

  async function act(task:()=>Promise<unknown>){
    setBusy(true);setError("");
    try{await task();await refresh();}catch(e){setError(String(e));}finally{setBusy(false);}
  }
  function toggle(){
    void act(async()=>{
      if(live)return invoke("debug_close");
      await invoke("debug_open",{mode,local:endpoint(cfg.bind,cfg.localPort,true),remote:mode==="client"?endpoint(cfg.host,cfg.port):null,capturePath:capture,framing:mode!=="udp"&&framed?rules[frameMode]:null,rule:armed?replyRule():null});
      setCounterBase({tx:0,rx:0});setPeer("");
    });
  }
  function send(cycle:boolean) {
    void act(async()=>{
      if(cycle && repeat)return invoke("debug_stop_repeat");
      const target=mode==="udp"?endpoint(cfg.host,cfg.port):destination;
      if(!target)throw Error("请选择已连接的对端");
      const data=payload(content,format,end,escapes);
      if(!data.length||data.length>65507)throw Error("单次发送长度须为 1 至 65507 字节");
      await invoke("debug_send",{peer:target,connectionId:connection?.id??null,data,interval:cycle?Number(period):null,checksum:checksum||null});
      setHistory(old=>[{text:content,format,end,escapes,checksum},...old.filter(p=>p.text!==content||p.format!==format||p.end!==end||p.escapes!==escapes||p.checksum!==checksum)].slice(0,24));
    });
  }
  function savePresets(next:Preset[]){
    try{localStorage.setItem(presetKey,JSON.stringify(next));setPresets(next);setError("");}catch(e){setError(String(e));}
  }
  function switchFormat(next:Format) {
    if(next===format)return;
    try {
      if(content && next==="hex"){
        const bytes=payload(content,"text",end,escapes);
        setContent(Array.from(bytes,b=>b.toString(16).padStart(2,"0").toUpperCase()).join(" "));
        setEnd("");
      }else if(content){
        setContent(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(Uint8Array.from(payload(content,"hex",""))));
      }
      setFormat(next);setEscapes(false);setError("");
    }catch{setError("这些字节无法无损转为 UTF-8 文本。可继续按 HEX 发送，或清空后切换。");}
  }
  const canSend=live && !busy && !!content && (mode==="udp" || !!destination);
  function restore(p?:Preset){if(p){setContent(p.text);setFormat(p.format);setEnd(p.end);setEscapes(!!p.escapes);setChecksum(p.checksum||"");}}
  function replyRule(){return {trigger:payload(trigger,"hex",""),response:payload(response,"hex","")};}
  function toggleRule(){void act(async()=>{
    const rule=armed?null:replyRule();
    if(live)await invoke("debug_reply_rule",{rule});
    setArmed(!!rule);
  });}
  function toggleCapture(){void act(async()=>{
    const path=capture?null:await save({title:"追加保存接收数据",defaultPath:"debug-rx.log",filters:[{name:"接收日志",extensions:["log"]}]});
    if(!capture&&!path)return;
    if(live)await invoke("debug_capture",{path});
    setCapture(path);
  });}
  function sendMany(kind:"file"|"lines"){void act(async()=>{
    const peer=mode==="udp"?endpoint(cfg.host,cfg.port):destination;
    const size=Number(chunk), delay=Number(period);
    if(kind==="file" && (!file?.size||!Number.isInteger(size)||size<1||size>65507))throw Error("请选择非空文件，分块大小须为 1–65507 字节");
    if(kind==="lines" && (!Number.isInteger(delay)||delay<50||delay>3600000))throw Error("批次间隔须为 50–3600000 ms");
    const batch=kind==="lines"?content.split(/\r?\n/).filter(s=>s.trim()).map(s=>payload(s,format,end,escapes)):[];
    if(kind==="lines" && !batch.length)throw Error("请先输入需要逐行发送的指令");
    const count=kind==="file"?Math.ceil(file!.size/size):batch.length;
    cancel.current=false;
    try{
      for(let i=0;i<count&&!cancel.current;i++){
        setProgress((kind==="file"?"文件分块 ":"批量指令 ")+(i+1)+"/"+count);
        const data=kind==="file"?Array.from(new Uint8Array(await file!.slice(i*size,(i+1)*size).arrayBuffer())):batch[i];
        if(cancel.current)break;
        await invoke("debug_send",{peer,connectionId:connection?.id??null,data,interval:null,checksum:kind==="file"?null:checksum||null});
        if(kind==="lines" && i+1<count){const until=Date.now()+delay;while(!cancel.current && Date.now()<until)await new Promise(r=>setTimeout(r,Math.min(100,until-Date.now())));}
      }
    }finally{setProgress("");}
  });}
  const loadRecord = useCallback((hex: string) => {
    setContent(hex); setFormat("hex"); setEscapes(false); setEnd(""); setChecksum("");
  }, []);
  const useReplyTarget = useCallback((address: string) => {
    const split = address.lastIndexOf(":");
    const host = address.slice(0, split).replace(/^\[|\]$/g, "");
    setConfigs(all => ({...all, udp: {...all.udp, host, port: address.slice(split + 1)}}));
  }, []);
  return <main className="debug-view" hidden={!visible} data-collapsed={collapsed}>
    <aside className="debug-config">
      {collapsed && <button className="btn btn-slim debug-collapse" aria-label="展开调试设置" aria-expanded={false} onClick={()=>setCollapsed(false)}>›</button>}
      <OverlayScrollArea className="debug-settings-scroll" label="调试设置">
      <div className="debug-settings"><section><header className="debug-settings-head"><h2>网络设置</h2><button className="btn btn-slim" aria-label="折叠调试设置" aria-expanded onClick={()=>setCollapsed(true)}>‹</button></header><div className="debug-fields">
      <div className="segments segments-inline" aria-label="通信模式">{(Object.keys(modes) as Mode[]).map(k=><button key={k} className="segment" disabled={live||busy} aria-pressed={k===mode} onClick={()=>{setMode(k);setError("");}}>{modes[k]}</button>)}</div>
      <label>本地 IP<select className="select" aria-label="本地 IP" disabled={live||busy} value={cfg.bind} onChange={e=>change("bind",e.target.value)}>
        <option value="0.0.0.0">全部 IPv4 地址</option><option value="::">全部 IPv6 地址</option>
        {interfaces.map(([name,ip])=><option key={name+ip} value={ip}>{ip} · {name}</option>)}
        {!["0.0.0.0","::"].includes(cfg.bind)&&!interfaces.some(([,ip])=>ip===cfg.bind)&&<option value={cfg.bind}>{cfg.bind}（未检测到）</option>}
      </select></label>
      <label>本地端口<input className="input debug-port" disabled={live||busy} type="number" min="0" max="65535" value={cfg.localPort} onChange={e=>change("localPort",e.target.value)}/></label>
      {mode!=="server" && <><label>远端 IP<input className="input" disabled={busy||(mode==="client"&&live)||repeat} value={cfg.host} onChange={e=>change("host",e.target.value)}/></label>
        <label>远端端口<input className="input debug-port" type="number" min="1" max="65535" disabled={busy||(mode==="client"&&live)||repeat} value={cfg.port} onChange={e=>change("port",e.target.value)}/></label></>}
      <button className="btn" data-primary={!live} data-danger={live} disabled={busy} onClick={toggle}>{live?"关闭会话":mode==="client"?"连接服务端":"打开会话"}</button>
</div></section>
      {mode!=="udp" && <section><h2>TCP 拆帧</h2><fieldset disabled={live||busy} className="debug-frame-options">
        <label className="debug-check"><input type="checkbox" checked={framed} onChange={e=>setFramed(e.target.checked)}/>按业务帧查看</label>
        {framed && <TcpFraming rule={rules[frameMode]} selectMode={setFrameMode} change={r=>setRules(old=>({...old,[r.mode]:r}))}/>}
      </fieldset></section>}
      <section><h2>接收显示</h2>      <div className="segments segments-inline">{(["hex","text"] as const).map(k=><button key={k} className="segment" aria-pressed={display===k} onClick={()=>setDisplay(k)}>{k==="hex"?"HEX 显示":"文本显示"}</button>)}</div>

        <label className="debug-check"><input type="checkbox" checked={metadata} onChange={e=>setMetadata(e.target.checked)}/>显示时间、方向和对端</label>
        <label className="debug-check"><input type="checkbox" checked={wrap} onChange={e=>setWrap(e.target.checked)}/>自动换行</label>
        <label className="debug-check"><input type="checkbox" checked={hideRx} onChange={e=>setHideRx(e.target.checked)}/>隐藏接收数据显示</label>
        <label className="debug-check" title={capture??""}><input type="checkbox" disabled={busy} checked={!!capture} onChange={toggleCapture}/>接收保存到文件</label>
        <div className="debug-actions"><button className="btn btn-slim" disabled={!live||busy} onClick={()=>void act(async()=>{
          const path=status?.archiving?null:await save({title:"新建会话档案",defaultPath:"debug-session.ndjson"});
          if(status?.archiving||path) await invoke("debug_archive_set",{path});
        })}>{status?.archiving?"停止记录会话":"记录完整会话"}</button><DebugArchive/></div>
        {capture && <small className="debug-path" title={capture}>{live&&status?.recording?"正在保存":"保存路径"} · {capture}</small>}
      </section>
      <section><h2>发送设置</h2><div className="segments segments-inline">      {(["text","hex"] as const).map(k=><button key={k} className="segment" aria-pressed={format===k} onClick={()=>switchFormat(k)}>{k==="text"?"UTF-8 文本":"HEX 字节"}</button>)}</div>
      {format==="text" && <label className="debug-field">行尾<select className="select" aria-label="追加行尾" value={end} onChange={e=>setEnd(e.target.value)}><option value="">无行尾</option><option value={"\r\n"}>CRLF</option><option value={"\n"}>LF</option></select></label>}
      {format==="text" && <label className="debug-check" title={String.raw`支持 \r、\n、\t、\0、\\ 和 \xNN`}><input type="checkbox" checked={escapes} onChange={e=>setEscapes(e.target.checked)}/>解析转义字符</label>}
      <label className="debug-field">追加校验<select className="select" aria-label="追加校验" value={checksum} onChange={e=>setChecksum(e.target.value as ChecksumAlgo|"")}>
        <option value="">无校验</option>{Object.entries({sum8:"SUM8",sum16:"SUM16",xor8:"XOR8",crc16Modbus:"CRC16/MODBUS",crc16Ccitt:"CRC16/CCITT-FALSE",crc16Xmodem:"CRC16/XMODEM",crc32:"CRC32"}).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select></label>
        <label className="debug-field">周期（ms） <input className="input debug-port" type="number" min="50" max="3600000" disabled={repeat} value={period} onChange={e=>setPeriod(e.target.value)}/></label>
        <button className="btn" disabled={!live||busy||(!repeat&&(!content||(mode!=="udp"&&!destination)))} onClick={()=>send(true)}>{repeat?"停止定时":"定时发送"}</button>
      <button className="btn" disabled={!canSend||repeat} title="每行一条指令，按上述周期发送" onClick={()=>sendMany("lines")}>逐行批量发送</button>
      </section>
      <details className="debug-extra"><summary>文件发送</summary><div>
        <div className="debug-file-picker">
          <input ref={filePicker} type="file" hidden disabled={busy} onChange={e=>{const picked=e.currentTarget.files?.[0];if(picked)setFile(picked);}}/>
          <button type="button" className="btn" aria-label="选择发送文件" disabled={busy} onClick={()=>filePicker.current?.click()}>{file?"更换文件…":"选择文件…"}</button>
          <span title={file?.name}>{file?.name??"未选择文件"}</span>
        </div>
        <label className="debug-field">分块字节<input className="input" type="number" min="1" max="65507" value={chunk} onChange={e=>setChunk(e.target.value)}/></label>
        <button className="btn" disabled={!live||busy||repeat||!file||(mode!=="udp"&&!destination)} onClick={()=>sendMany("file")}>发送原始文件</button></div></details>
      <details className="debug-extra"><summary>自动应答{armed?" · 已启用":""}</summary><div>
        <label>触发 HEX<input className="input" aria-label="触发 HEX" placeholder="50 49 4E 47" disabled={armed} value={trigger} onChange={e=>setTrigger(e.target.value)}/></label>
        <label>应答 HEX<input className="input" aria-label="应答 HEX" placeholder="50 4F 4E 47" disabled={armed} value={response} onChange={e=>setResponse(e.target.value)}/></label>
        <button className="btn" disabled={busy||(!armed&&(!trigger||!response))} onClick={toggleRule}>{armed?"关闭应答":"启用应答"}</button></div></details>
      </div></OverlayScrollArea>
    </aside>
    <div className="debug-work" ref={work} style={{gridTemplateRows:logHeight+"px 6px minmax(0,1fr)"}}>
    <DebugTranscript generation={status?.generation??0} lines={lines} gap={gap} visible={visible} display={display} wrap={wrap} metadata={metadata} hideRx={hideRx}
      onClear={()=>{setLines([]);setGap(0);}} onLoad={loadRecord}
      onSetUdpTarget={mode==="udp" && live && !repeat && !busy ? useReplyTarget : undefined}/>
    <Separator label="通信记录高度" controls="debug-log" min={minLog} max={maxLog} value={logHeight} onResize={v=>setLogShare(Math.min(maxLog,Math.max(minLog,v))/height)}/>
    <section className="debug-composer"><header className="screen-head"><strong>发送内容</strong>
      {mode==="server" && <label className="debug-send-connection">发送到
        <select className="select" aria-label="客户端" value={connection?.id??""} disabled={!live||!connections.length||repeat||busy} onChange={e=>setPeer(e.target.value)}>
          <option value="">{connections.length?"请选择客户端":live?"等待客户端连接":"尚未监听"}</option>
          {connections.map(c=><option key={c.id} value={c.id}>{c.peer} · #{c.id}</option>)}
        </select>
      </label>}
      <div className="debug-actions">
      <select className="select" aria-label="常用指令" value="" onChange={e=>restore(presets[Number(e.target.value)])}><option value="">常用指令</option>
        {presets.map((p,i)=><option key={i} value={i}>{p.format==="hex"?"HEX":"文本"} · {p.text.slice(0,40)}</option>)}</select>
      <button className="btn btn-slim" disabled={!content.trim()} onClick={()=>savePresets([{text:content,format,end,escapes,checksum},...presets.filter(p=>p.text!==content||p.format!==format||p.end!==end||p.escapes!==escapes||p.checksum!==checksum)].slice(0,24))}>记住指令</button>
      <select className="select" disabled={!history.length} aria-label="发送历史" value="" onChange={e=>restore(history[Number(e.target.value)])}><option value="">发送历史</option>
        {history.map((p,i)=><option key={i} value={i}>{p.format==="hex"?"HEX":"文本"} · {p.text.slice(0,40)}</option>)}</select>
      <button className="btn btn-slim" disabled={!content} onClick={()=>setContent("")}>清空输入</button></div></header>
      <div className="debug-editor"><textarea className="input" aria-label="待发送内容" spellCheck={false} value={content} onChange={e=>setContent(e.target.value)}
        onKeyDown={e=>{if((e.ctrlKey||e.metaKey)&&e.key==="Enter"&&!e.nativeEvent.isComposing){e.preventDefault();if(canSend)send(false);}}} placeholder={format==="hex"?"例如 01 03 00 00 00 02":"输入 UTF-8 文本"}/>
      <button className="btn" data-primary="true" title="Ctrl / ⌘ + Enter" disabled={!canSend} onClick={()=>send(false)}>发送一次</button></div>
      <DebugSendPreview content={content} format={format} end={end} escapes={escapes} checksum={checksum} target={mode==="udp" ? [cfg.host.includes(":") ? "["+cfg.host.replace(/^\[|\]$/g,"")+"]" : cfg.host,cfg.port].join(":") : destination}/>
    </section></div>
    <footer className="debug-status"><b>{live?"会话已打开":"会话已关闭"}</b><span>{status?.local}</span>
      {(error||pollError||interfaceError||status?.archive_error||status?.capture_error) && <span role="alert">{error||pollError||interfaceError||status?.archive_error||status?.capture_error} <PortConflict message={error}/></span>}
      {progress && <><span>{progress}</span><button className="btn btn-slim" onClick={()=>{cancel.current=true;}}>停止批次</button></>}
      <span>发送 {formatBytes(Math.max(0,(status?.tx??0)-counterBase.tx))} · 接收 {formatBytes(Math.max(0,(status?.rx??0)-counterBase.rx))}
        {" "}<button className="btn btn-slim" disabled={!status} onClick={()=>setCounterBase({tx:status?.tx??0,rx:status?.rx??0})}>复位计数</button></span></footer>
  </main>;
}
