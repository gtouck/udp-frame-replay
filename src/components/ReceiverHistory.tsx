import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatClock } from "../api";
import { frameHex } from "../frameData";
import type { PacketInfo } from "./PacketDetail";
import OverlayScrollArea from "./OverlayScrollArea";
import PreviewPanel from "./PreviewPanel";

interface Row extends PacketInfo { bytes: number[] }
interface Page { start: number; total: number; rows: Row[] }
interface Hit { index: number; id: number; offset: number }
const H = 24, BYTE = 24, INFO = 398;
const empty: Page = { start: 0, total: 0, rows: [] };

function historyHex(bytes: number[], byteStart: number, hitOffset: number, hitLength: number) {
  const hex = frameHex(bytes);
  const first = Math.max(0, hitOffset - byteStart);
  const end = Math.min(bytes.length, hitOffset + hitLength - byteStart);
  if (first >= end) return hex;

  return <>
    {first > 0 && <span style={{width:first*BYTE}}>{hex.slice(0,first*3)}</span>}
    <span data-hit="true" style={{width:(end-first)*BYTE}}>{hex.slice(first*3,end*3)}</span>
    {hex.slice(end*3)}
  </>;
}

export default function ReceiverHistory({ visible, session, source, tick, preview, inspect }: {
  visible:boolean; session:number; source:string; tick:unknown; preview:boolean; inspect:(row:PacketInfo)=>void;
}) {
  const columns = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [page,setPage] = useState(empty);
  const [window,setWindow] = useState({start:0,byte:0,rows:32,bytes:64});
  const [byteStart,setByteStart] = useState(0);
  const [follow,setFollow] = useState(true);
  const [selected,select] = useState<number>();
  const [query,setQuery] = useState("");
  const [hit,setHit] = useState<Hit|null>(null);
  const [notice,setNotice] = useState("");
  const searchToken=useRef(0), request=useRef(0);
  const [maxLength,setMaxLength]=useState(0);
  const [refresh,refreshPage]=useState(0);
  const pulse=follow?tick:null;
  const hitLength=hit&&!query.trim().startsWith("#")?query.replace(/\s/g,"").length/2:0;
  function measure() {
    const el=viewport.current;
    if(!el || !el.clientHeight)return;
    if(columns.current) columns.current.scrollLeft=el.scrollLeft;
    const next={start:Math.max(0,Math.floor(el.scrollTop/H)-3),byte:Math.max(0,Math.floor((el.scrollLeft-INFO)/BYTE)-2),
      rows:Math.ceil(el.clientHeight/H)+7,bytes:Math.max(32,Math.ceil(el.clientWidth/BYTE)+4)};
    setWindow(old=>old.start===next.start&&old.byte===next.byte&&old.rows===next.rows&&old.bytes===next.bytes?old:next);
  }
  useLayoutEffect(()=>{const el=viewport.current!;const observer=new ResizeObserver(measure);observer.observe(el);measure();return ()=>observer.disconnect();},[]);
  const start=follow?-1:window.start;
  useEffect(()=>{
    if(!visible || !session)return;
    const token=++request.current;
    invoke<Page>("receiver_history_page",{session,source:source||null,start,count:window.rows,byteStart:window.byte,byteCount:window.bytes})
      .then(p=>{if(request.current===token){setByteStart(window.byte);setPage(p);setMaxLength(len=>Math.max(len,...p.rows.map(r=>r.length)));}})
      .catch(e=>{if(request.current===token)setNotice(String(e));});
    return ()=>{request.current++;};
  },[visible,session,source,start,window.rows,window.byte,window.bytes,pulse,refresh]);
  useLayoutEffect(()=>{if(follow&&viewport.current)viewport.current.scrollTop=viewport.current.scrollHeight;},[follow,page]);
  useEffect(()=>()=>{searchToken.current++;},[]);
  function pause(){setFollow(false);}
  async function search(direction:"next"|"prev"){
    const text=query.trim(), byId=text.startsWith("#"), hex=text.replace(/\s/g,"");
    if(byId?!/^#\d+$/.test(text):! /^(?:[\da-f]{2})+$/i.test(hex)){setNotice("输入 #包序号 或成对的 HEX 字节");return;}
    pause();
    const token=++searchToken.current;
    try{
      const found=await invoke<Hit|null>("receiver_history_find",{session,source:source||null,packetId:byId?Number(text.slice(1)):null,
        hex:byId?null:hex,fromId:hit?.id??null,direction});
      if(token!==searchToken.current)return;
      if(!found){setNotice("此方向没有匹配的数据包");return;}
      select(found.id);setHit(found);setNotice(`#${found.id} · 偏移 ${found.offset}`);
      const el=viewport.current!;
      // 先扩展滚动范围，下一帧再定位长包末尾。
      setMaxLength(n=>Math.max(n,found.offset+hex.length/2+1));
      const p=await invoke<Page>("receiver_history_page",{session,source:source||null,start:found.index,count:window.rows,byteStart:found.offset,byteCount:window.bytes});
      if(token!==searchToken.current)return;
      ++request.current;setPage(p);setByteStart(found.offset);
      requestAnimationFrame(()=>{if(token!==searchToken.current)return;el.scrollTop=found.index*H;el.scrollLeft=found.offset===0?0:INFO+found.offset*BYTE;measure();refreshPage(n=>n+1);});
    }catch(e){if(token===searchToken.current)setNotice(String(e));}
  }
  return <PreviewPanel title="最近数据包" className="rx-history" tools={<div className="rx-tools">
    <input className="input" aria-label="搜索最近数据包" placeholder="#包序号 / HEX 字节" value={query}
      onChange={e=>{setQuery(e.target.value);setHit(null);setNotice("");searchToken.current++;pause();}}
      onKeyDown={e=>{if(e.key==="Enter")void search(e.shiftKey?"prev":"next");}}/>
    <button className="btn btn-slim" aria-label="上一个匹配" disabled={!query} onClick={()=>void search("prev")}>↑</button>
    <button className="btn btn-slim" aria-label="下一个匹配" disabled={!query} onClick={()=>void search("next")}>↓</button>
    <button className="btn btn-slim" disabled={follow} onClick={()=>{searchToken.current++;setFollow(true);setHit(null);setNotice("");select(undefined);}}>回到最新</button>
  </div>}>
    <div className="rx-history-summary" role="status">{notice || `${source || "全部来源"} · ${page.total.toLocaleString()} 包`}</div>
    <div ref={columns} className="rx-column-clip" aria-hidden="true">
      <div className="rx-column-head" style={{width:INFO+maxLength*BYTE}}>
        <div className="rx-history-meta"><span>包序号</span><span>接收时间</span><span>来源</span><span>长度</span><span /></div>
        <span>十六进制</span>
      </div>
    </div>
    <OverlayScrollArea ref={viewport} label="最近数据包预览" className="screen-body rx-history-scroll" onScroll={measure} onBrowseHistory={pause}>
      {!page.total && <p className="screen-empty">{preview?"等待数据包":"实时预览已关闭"}</p>}
      <div style={{height:page.total*H,width:INFO+maxLength*BYTE,position:"relative",minWidth:"100%"}}>
        {page.rows.map((row,i)=><div className="rx-history-row" key={row.id} style={{top:(page.start+i)*H}}
          data-selected={selected===row.id} onClick={()=>{pause();select(row.id);}}>
          <div className="rx-history-meta"><span>#{row.id}</span><span>{formatClock(row.at)}</span><span title={row.source}>{row.source}</span><span>{row.length} B</span>
            <button className="dump-expand rx-inspect" onPointerDown={e=>{if(e.button===0){pause();select(row.id);inspect(row);}}}
              onClick={e=>{if(e.detail===0)inspect(row);}}>查看完整包</button></div>
          <div className="rx-history-bytes" style={{left:INFO+byteStart*BYTE}}>
            {historyHex(row.bytes,byteStart,hit?.id===row.id?hit.offset:0,hit?.id===row.id?hitLength:0)}
          </div>
        </div>)}
      </div>
    </OverlayScrollArea>
  </PreviewPanel>;
}
