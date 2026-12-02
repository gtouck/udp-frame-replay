import { memo, useMemo } from "react";
import type { ChecksumAlgo } from "../api";
import { previewPayload, type DebugFormat } from "./debugPayload";
import "./debug-send-preview.css";

type Props = {
  content: string;
  format: DebugFormat;
  end: string;
  escapes: boolean;
  checksum: ChecksumAlgo | "";
  target: string;
};

const bodyLimit = 32;
const hex = (bytes: number[]) => bytes.map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");

const DebugSendPreview = memo(function DebugSendPreview({ content, format, end, escapes, checksum, target }: Props) {
  const preview = useMemo(() => {
    try {
      return { frame: previewPayload(content, format, end, escapes, checksum) };
    } catch (error) {
      return { error: String(error instanceof Error ? error.message : error) };
    }
  }, [content, format, end, escapes, checksum]);
  const frame = preview.frame;

  return <section className="debug-send-preview" aria-label="发送预览">
    <div className="debug-send-preview-head">
      <strong>发送预览</strong>
      {frame && <span>{frame.total} 字节</span>}
      <span className="debug-send-target" title={target}>发送目标 {target || "未选择"}</span>
    </div>
    {frame ? <div className="debug-send-preview-bytes">
      {frame.bodyLength > 0 && <code>{hex(frame.data.slice(0, Math.min(bodyLimit, frame.bodyLength)))}</code>}
      {frame.bodyLength > bodyLimit && <span>… 省略 {frame.bodyLength - bodyLimit} 字节</span>}
      {frame.data.length > frame.bodyLength && <span>行尾 <code>{hex(frame.data.slice(frame.bodyLength, frame.bodyLength + bodyLimit))}</code>
        {frame.data.length - frame.bodyLength > bodyLimit && " …"}</span>}
      {frame.trailer.length > 0 && <span>校验 <code>{hex(frame.trailer)}</code></span>}
      {(!frame.data.length || frame.total > 65507) && <span role="status">单次发送长度须为 1 至 65507 字节</span>}
    </div> : <span role="status">{preview.error}</span>}
  </section>;
});

export default DebugSendPreview;
