import "./rate-curve.css";

const number = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 4 });

export default function RateReadout({ at, mbps, fps, frameUnit, error }: {
  at: number; mbps?: number; fps?: number; frameUnit: string; error?: boolean;
}) {
  const date = new Date(at);
  return <output className="rate-readout" aria-label="时刻速率">
    <time title={date.toLocaleString("zh-CN")}>{date.toLocaleTimeString("zh-CN", { hour12: false })}</time>
    <strong>{mbps === undefined ? "—" : number.format(mbps)} <small>Mbps</small></strong>
    <span>{fps === undefined ? "—" : number.format(fps)} {frameUnit}</span>
    {error && <span>读取失败</span>}
  </output>;
}
