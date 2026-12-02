import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import AppDialog from "./AppDialog";
import OverlayScrollArea from "./OverlayScrollArea";
import ByteGrid from "./ByteGrid";
import "./debug-archive.css";

type Entry = {
  id: number; time: string; local: string; peer: string; connection: number | null;
  kind: string; hex: string; note: string;
};
type Page = { rows: Entry[]; next: number | null; warning: string | null };
const direction = (kind: string) => ({ RX: "接收", TX: "发送", SYS: "事件" })[kind] ?? kind;

function Detail({ row, close }: { row: Entry; close: () => void }) {
  const [bytes] = useState(() => {
    const data = new Array<number>(row.hex.length / 2);
    for (let i = 0; i < data.length; i++) data[i] = parseInt(row.hex.slice(i * 2, i * 2 + 2), 16);
    return data;
  });
  return <AppDialog label="档案记录详情" title={`#${row.id} · ${direction(row.kind)} · ${bytes.length} B`}
    subtitle={row.time} onClose={close}>
    <div className="archive-meta">
      <span>本地 {row.local || "—"}</span><span>对端 {row.peer || "—"}</span>
      {row.connection !== null && <span>连接 #{row.connection}</span>}
      {row.note && <p>{row.note}</p>}
    </div>
    <ByteGrid bytes={bytes} />
  </AppDialog>;
}

function Viewer({ path, close }: { path: string; close: () => void }) {
  const [kind, setKind] = useState("");
  const [peer, setPeer] = useState("");
  const [connection, setConnection] = useState("");
  const [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<Entry>();
  const offset = offsets[offsets.length - 1];
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setError("");
    if (connection && (!/^\d+$/.test(connection) || !Number.isSafeInteger(Number(connection)))) {
      setError("连接编号须为非负整数");
      return;
    }
    const timer = setTimeout(() => {
      invoke<Page>("debug_archive_page", { path, offset, kind, peer: peer.trim(), connection: connection ? Number(connection) : null })
        .then(result => { if (active) setPage(result); })
        .catch(e => { if (active) setError(String(e)); });
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [path, offset, kind, peer, connection]);
  return <AppDialog className="archive-dialog" label="会话档案" title="会话档案" subtitle={path} onClose={close}>
    <div className="archive-filters">
      <label>方向<select className="select" value={kind} onChange={e => { setKind(e.target.value); setOffsets([0]); }}>
        <option value="">全部</option><option value="RX">接收</option><option value="TX">发送</option><option value="event">事件</option>
      </select></label>
      <label>对端<input className="input" value={peer} placeholder="地址或端口" onChange={e => { setPeer(e.target.value); setOffsets([0]); }}/></label>
      <label>连接<input className="input" value={connection} inputMode="numeric" placeholder="编号" onChange={e => { setConnection(e.target.value); setOffsets([0]); }}/></label>
    </div>
    <OverlayScrollArea className="archive-list" label="档案记录">
      {page?.rows.map(row => <button key={row.id} type="button" className="archive-row" onClick={() => setDetail(row)}>
        <span>#{row.id} · {direction(row.kind)}</span><time>{row.time}</time>
        <span>{row.peer || "—"}{row.connection !== null && ` · 连接 #${row.connection}`}</span>
        <span>{row.note || `${row.hex.length / 2} B`}</span>
      </button>)}
      {page && !page.rows.length && <p>{page.next !== null ? "本段无匹配记录，可继续翻页。" : "本页无匹配记录。"}</p>}
      {!page && <p role="status">{error || "正在读取档案…"}</p>}
    </OverlayScrollArea>
    {page?.warning && <div className="archive-warning" role="status">{page.warning}</div>}
    <footer className="archive-pages"><button className="btn btn-slim" disabled={offsets.length <= 1}
      onClick={() => setOffsets(items => items.slice(0,-1))}>上一页</button>
      <span>第 {offsets.length} 页</span>
      <button className="btn btn-slim" disabled={page?.next == null}
        onClick={() => { if (page?.next != null) setOffsets([...offsets, page.next]); }}>下一页</button>
    </footer>
    {detail && <Detail row={detail} close={() => setDetail(undefined)} />}
  </AppDialog>;
}

export default function DebugArchive() {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  async function choose() {
    setError("");
    try {
      const file = await open({ multiple: false, directory: false, title: "打开会话档案" });
      if (file) setPath(file);
    } catch (e) { setError(String(e)); }
  }
  return <><button className="btn btn-slim" onClick={() => void choose()}>打开会话档案</button>
    {error && <span role="alert">{error}</span>}
    {path && <Viewer path={path} close={() => setPath("")}/>}
  </>;
}
