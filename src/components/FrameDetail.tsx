import { useMemo } from "react";
import AppDialog from "./AppDialog";
import ByteGrid from "./ByteGrid";
import { type SentFrame } from "../api";
import { copyText } from "../clipboard";
import { frameHex, paint } from "../frameData";
import { useStore } from "../store";

export default function FrameDetail({
  frame,
  onClose,
}: {
  frame: SentFrame;
  onClose: () => void;
}) {
  const marks = useMemo(() => paint(frame.bytes.length, frame.spans), [frame]);

  const copy = async () => {
    try {
      await copyText(frameHex(frame.bytes));
      useStore.getState().setNotice(`已复制完整帧 · ${frame.len} B`, "info");
    } catch (error) {
      useStore.getState().setNotice(String(error));
    }
  };

  return (
    <AppDialog label="发送数据详情" title={`发送数据 · 第 ${frame.lineNo} 行 · ${frame.len} B`} onClose={onClose}
      actions={<button className="btn btn-slim" onClick={() => void copy()}>复制完整数据</button>}>
      <ByteGrid bytes={frame.bytes} marks={marks} />
      <footer className="frame-foot">
        完整显示 {frame.bytes.length} 字节 · 可滚动查看和选择文本
      </footer>
    </AppDialog>
  );
}
