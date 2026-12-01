import { useEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { hex2, type Span } from "../api";
import { ascii } from "../frameData";
import OverlayScrollArea from "./OverlayScrollArea";

export default function ByteGrid({ bytes, marks, match, matchLength = 0 }: {
  bytes: number[]; marks?: (Span["kind"] | null)[]; match?: number; matchLength?: number;
}) {
  const columns = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({ count: Math.ceil(bytes.length / 16), getScrollElement: () => scroll.current,
    estimateSize: () => 24, overscan: 8 });
  useEffect(() => { if (match !== undefined) rows.scrollToIndex(Math.floor(match / 16), { align: "center" }); }, [match, rows]);
  return <>
    <div className="frame-columns" ref={columns}><span>偏移（HEX）</span><span>十六进制 · 每行 16 字节</span><span>ASCII</span></div>
    <OverlayScrollArea className="frame-body" ref={scroll} label="完整字节视图" onScroll={e => { if(columns.current) columns.current.scrollLeft=e.currentTarget.scrollLeft; }}>
      {!bytes.length && <p>无载荷</p>}
      <div className="frame-rows" style={{height: rows.getTotalSize()}}>{rows.getVirtualItems().map(row => {
        const offset = row.index * 16, values = bytes.slice(offset, offset + 16);
        return <div key={offset} className="frame-row" style={{transform: `translateY(${row.start}px)`}}>
          <span className="frame-offset">{offset.toString(16).toUpperCase().padStart(4,"0")}</span>
          <span className="dump-hex">{values.map((b,i) => <span key={i} data-byte={offset+i} data-mark={marks?.[offset+i] ?? undefined}
            data-found={match !== undefined && offset+i >= match && offset+i < match+matchLength || undefined}>{hex2(b)}{i+1<values.length?" ":""}</span>)}</span>
          <span className="frame-ascii">{values.map(ascii).join("")}</span></div>;
      })}</div>
    </OverlayScrollArea>
  </>;
}
