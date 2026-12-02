import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import AppDialog from "./AppDialog";
import "./rate-curve.css";

type Direction = "sender" | "receiver";
type Unit = "mbps" | "fps";
type Point = { at: number; mbps: number; fps: number };
type History = { started: boolean; finished: boolean; points: Point[] };
const number = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 4 });
const clock = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour12: false });

function Plot({ points, unit, frameUnit }: { points: Point[]; unit: Unit; frameUnit: string }) {
  const unitLabel = unit === "mbps" ? "Mbps" : frameUnit;
  const [cursor, setCursor] = useState<number | null>(null);
  const first = points[0], last = points[points.length - 1];
  const peak = Math.max(...points.map(p => p[unit]));
  const max = peak || 1;
  const x = (at: number) => last.at === first.at ? 50 : 100 * (at - first.at) / (last.at - first.at);
  const y = (p: Point) => 96 - 92 * p[unit] / max;
  const index = cursor === null ? points.length - 1 : points.reduce((best, p, i) =>
    Math.abs(p.at - cursor) < Math.abs(points[best].at - cursor) ? i : best, 0);
  const selected = points[index];
  const readout = <output className="rate-readout"><time>{clock(selected.at)}</time>
    <strong>{number.format(selected.mbps)} <small>Mbps</small></strong>
    <span>{number.format(selected.fps)} {frameUnit}</span></output>;
  if (points.length === 1) return readout;
  return <>
    <div className="rate-axis"><span>峰值 {number.format(peak)} {unitLabel}</span></div>
    <div className="rate-plot" tabIndex={0} role="slider" aria-label="查看采样点" aria-valuemin={1}
      aria-valuemax={points.length} aria-valuenow={index + 1} aria-valuetext={clock(selected.at) + " " + number.format(selected[unit]) + " " + unitLabel}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect();
        setCursor(first.at + (e.clientX - box.left) / box.width * (last.at - first.at));
      }} onPointerLeave={() => setCursor(null)} onBlur={() => setCursor(null)}
      onKeyDown={e => {
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: points.length - 1 }[e.key];
        if (next !== undefined) { e.preventDefault(); setCursor(points[Math.max(0, Math.min(next, points.length - 1))].at); }
      }}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {[4, 50, 96].map(v => <line key={v} x1="0" x2="100" y1={v} y2={v} />)}
        <polyline points={points.map(p => x(p.at) + "," + y(p)).join(" ")} />
        <line className="rate-guide" x1={x(selected.at)} x2={x(selected.at)} y1="0" y2="100" />
      </svg>
      <i style={{left: x(selected.at) + "%", top: y(selected) + "%"}} />
    </div>
    <div className="rate-axis"><span>{clock(first.at)}</span><span>{clock(last.at)}</span></div>
    {readout}
  </>;
}

function CurveDialog({ direction, title, frameUnit, close }: { direction: Direction; title: string; frameUnit: string; close: () => void }) {
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState("");
  const [unit, setUnit] = useState<Unit>("mbps");
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await invoke<History>(direction + "_rates");
        if (disposed) return;
        setHistory(data);
        setError("");
        if (data.finished) return;
      } catch (err) { if (!disposed) setError(String(err)); }
      if (!disposed) timer = setTimeout(refresh, 1000);
    }
    void refresh();
    return () => { disposed = true; clearTimeout(timer); };
  }, [direction]);
  const hasCurve = (history?.points.length ?? 0) > 1;
  return <AppDialog title={title} label={title} onClose={close} className={"rate-dialog" + (hasCurve ? "" : " rate-compact")}
    actions={hasCurve && <div className="segments segments-inline">{(["mbps", "fps"] as const).map(key =>
      <button key={key} className="segment" aria-pressed={unit === key} onClick={() => setUnit(key)}>{key === "mbps" ? "载荷带宽" : frameUnit}</button>)}</div>}
    subtitle={(history?.started ? history.finished ? "已结束" : "实时" : "尚无记录") + " · 最近 5 分钟"}>
    <div className="rate-content">
      {error && <p role="alert">{error}</p>}
      {history?.points.length ? <Plot points={history.points} unit={unit} frameUnit={frameUnit} /> :
        !error && <p className="rate-empty">{!history ? "正在读取曲线…" : history.started ? "等待首个采样点…" : "开始" + (direction === "sender" ? "发送" : "监听") + "后将自动记录速率。"}</p>}
    </div>
  </AppDialog>;
}

export default function RateCurve({ direction, frameUnit = "帧/秒" }: { direction: Direction; frameUnit?: string }) {
  const [open, setOpen] = useState(false);
  const title = (direction === "sender" ? "发送" : "接收") + "速率曲线";
  return <><button className="btn btn-slim rate-trigger" title={title} aria-label={title} onClick={() => setOpen(true)}>曲线</button>
    {open && createPortal(<CurveDialog direction={direction} title={title} frameUnit={frameUnit} close={() => setOpen(false)} />, document.body)}</>;
}
