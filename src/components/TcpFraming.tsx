export type Framing =
  | { mode: "fixed"; size: number }
  | { mode: "sync"; header: string }
  | { mode: "length"; offset: number; width: number; little: boolean; payload: boolean; adjustment: number };

export const initialFraming = {
  fixed: {mode:"fixed", size:32},
  sync: {mode:"sync", header:"AA 55"},
  length: {mode:"length", offset:0, width:2, little:false, payload:true, adjustment:0},
} satisfies Record<Framing["mode"], Framing>;

export default function TcpFraming({ rule, change, selectMode }: {
  rule: Framing; change: (r: Framing) => void; selectMode: (mode: Framing["mode"]) => void;
}) {
  return <div className="rx-framing">
    <label>拆帧方式<select className="select" value={rule.mode} onChange={e => selectMode(e.target.value as Framing["mode"])}>
      <option value="fixed">定长</option><option value="sync">同步头</option><option value="length">长度域</option></select></label>
    {rule.mode === "fixed" && <label>帧长（字节）<input className="input" type="number" min={1} max={1048576}
      value={rule.size} onChange={e=>change({...rule,size:Number(e.target.value)})}/></label>}
    {rule.mode === "sync" && <label>同步头（HEX）<input className="input" value={rule.header}
      onChange={e=>change({...rule,header:e.target.value})}/></label>}
    {rule.mode === "length" && <>
      <label>字段偏移（字节）<input className="input" type="number" min={0} value={rule.offset} onChange={e=>change({...rule,offset:Number(e.target.value)})}/></label>
      <label>字段宽度<select className="select" value={rule.width} onChange={e=>change({...rule,width:Number(e.target.value)})}>
        {[1,2,4].map(w=><option key={w} value={w}>{w} 字节</option>)}</select></label>
      <label>字节序<select className="select" value={rule.little?"le":"be"} onChange={e=>change({...rule,little:e.target.value==="le"})}>
        <option value="be">大端</option><option value="le">小端</option></select></label>
      <label>长度值含义<select className="select" value={rule.payload?"payload":"frame"} onChange={e=>change({...rule,payload:e.target.value==="payload"})}>
        <option value="payload">字段后的字节数</option><option value="frame">整帧字节数</option></select></label>
      <label>长度修正（字节）<input className="input" type="number" value={rule.adjustment}
        onChange={e=>change({...rule,adjustment:Number(e.target.value)})}/></label>
    </>}
    {rule.mode === "sync" && <small>遇到下一个同步头时输出上一帧；对端正常结束时输出最后一帧。</small>}
  </div>;
}
