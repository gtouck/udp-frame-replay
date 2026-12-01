import { useEffect, useMemo, useRef, useState } from "react";
import AppDialog from "./AppDialog";
import ByteGrid from "./ByteGrid";
import { formatClock } from "../api";
import { frameHex } from "../frameData";
import { copyText } from "../clipboard";

export interface PacketInfo { id: number; source: string; length: number; at: number }
export interface FullPacket extends PacketInfo { bytes: number[] }

export default function PacketDetail({ packet, close }: { packet: FullPacket; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [notice, setNotice] = useState("");
  const [range, setRange] = useState<[number, number] | null>(null);
  const hex = useMemo(() => frameHex(packet.bytes), [packet]);
  const needle = query.replace(/\s/g, "").toUpperCase();
  const valid = /^(?:[0-9A-F]{2})+$/.test(needle);
  const matches = useMemo(() => {
    const result: number[] = [];
    if (!valid) return result;
    const pattern = needle.match(/../g)!.join(" ");
    for (let at = hex.indexOf(pattern); at >= 0; at = hex.indexOf(pattern, at + 1)) {
      if (at % 3 === 0) result.push(at / 3);
    }
    return result;
  }, [hex, valid, needle]);
  const match = matches[index];
  useEffect(() => {
    function selection() {
      const sel = window.getSelection();
      const byte = (node: Node | null) => (node?.parentElement?.closest<HTMLElement>("[data-byte]"));
      const a = byte(sel?.anchorNode ?? null), b = byte(sel?.focusNode ?? null);
      if (!sel?.isCollapsed && a && b && dialog.current?.contains(a) && dialog.current?.contains(b)) {
        const first = Number(a.dataset.byte), last = Number(b.dataset.byte);
        setRange([Math.min(first, last), Math.max(first, last) + 1]);
      } else setRange(null);
    }
    document.addEventListener("selectionchange", selection);
    return () => document.removeEventListener("selectionchange", selection);
  }, []);
  async function copy(text: string) {
    try { await copyText(text); setNotice("已复制"); } catch (e) { setNotice(String(e)); }
  }
  return <AppDialog dialogRef={dialog} label="数据包详情" title={`数据包 #${packet.id} · ${packet.length} B`}
    subtitle={`${packet.source} · ${formatClock(packet.at)}`} onClose={close} actions={<>
      <button className="btn btn-slim" onClick={() => void copy(hex)}>复制整包 HEX</button>
      <button className="btn btn-slim" disabled={!range} onMouseDown={e => e.preventDefault()}
        onClick={() => range && void copy(frameHex(packet.bytes.slice(...range)))}>复制选中字节</button>
      </>}>
    <div className="rx-search"><input aria-label="搜索十六进制字节" className="input" value={query}
      placeholder="搜索 HEX，如 AA 55" onChange={e => { setQuery(e.target.value); setIndex(0); }} />
      <button className="btn btn-slim" disabled={!matches.length} onClick={() => setIndex((index + matches.length - 1) % matches.length)}>上一个</button>
      <button className="btn btn-slim" disabled={!matches.length} onClick={() => setIndex((index + 1) % matches.length)}>下一个</button>
      <span>{needle && (!valid ? "请输入成对的十六进制数字" : match === undefined ? "无匹配" : `${index + 1}/${matches.length} · 偏移 0x${match.toString(16).toUpperCase()}`)}</span></div>
    <ByteGrid bytes={packet.bytes} match={match} matchLength={needle.length / 2} /><footer className="frame-foot">{notice || "拖选十六进制字节可复制选区"}</footer>
  </AppDialog>;
}
