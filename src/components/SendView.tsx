import PreviewPanel from "./PreviewPanel";
import { useEffect, useRef, useState } from "react";
import { formatCount, loadSentFrame, SEND_PREVIEW_BYTES, type SentFrame } from "../api";
import { ascii, frameHex, paint } from "../frameData";
import { useStore } from "../store";
import OverlayScrollArea from "./OverlayScrollArea";
import FrameDetail from "./FrameDetail";
import { useRowMenu } from "./RowMenu";

function previewHex(bytes: number[], spans: SentFrame["spans"]) {
  if (!spans?.length) return frameHex(bytes);
  const marks = paint(bytes.length, spans);
  const runs = [];
  for (let start = 0; start < bytes.length;) {
    let end = start + 1;
    while (end < bytes.length && marks[end] === marks[start]) end++;
    const text = frameHex(bytes.slice(start, end)) + (end < bytes.length ? " " : "");
    runs.push(<span key={start} data-mark={marks[start] ?? undefined}>{text}</span>);
    start = end;
  }
  return runs;
}

function SendCount() {
  const sent = useStore((s) => s.engine?.sentFrames);
  return <span className="screen-note">
    {sent !== undefined && `采样显示 · 实际已发 ${formatCount(sent)} 帧 · 右键复制 / 双击查看全部`}
  </span>;
}

export default function SendView() {
  const frames = useStore((s) => s.frames);
  const hasEngine = useStore((s) => s.engine !== null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const rowMenu = useRowMenu();
  const [detail, setDetail] = useState<SentFrame | null>(null);
  const inspectVersion = useRef(0);

  const inspect = async (pending: Promise<SentFrame>) => {
    const version = ++inspectVersion.current;
    try {
      const frame = await pending;
      if (version === inspectVersion.current) setDetail(frame);
    } catch (error) {
      if (version === inspectVersion.current) useStore.getState().setNotice(String(error));
    }
  };

  // 跟随最新帧，但使用者往上翻看历史时不要把他拽回来
  useEffect(() => {
    const el = bodyRef.current;
    if (el && pinned.current && !rowMenu.menu && !detail) {
      el.scrollTop = el.scrollHeight;
    }
  }, [frames, rowMenu.menu, detail]);

  const onScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  // 没有修改规则时不占地方摆图例
  const hasMarks = frames.some((f) => (f.spans?.length ?? 0) > 0);

  return (
    <PreviewPanel title="发送数据" tools={<>

        {hasMarks && (
          <div className="legend">
            <span className="legend-item" data-mark="insert">
              插入
            </span>
            <span className="legend-item" data-mark="replace">
              替换
            </span>
            <span className="legend-item" data-mark="computed">
              计算值
            </span>
          </div>
        )}

        <SendCount />
      </>}>

      <OverlayScrollArea
        className="screen-body"
        ref={bodyRef}
        onScroll={onScroll}
      >
        {frames.length === 0 ? (
          <div className="screen-empty">
            {hasEngine ? "等待第一帧…" : "开始发送后这里显示实际发出的字节"}
          </div>
        ) : (
          <div className="dump">
            {frames.map((f) => {
              const shown = f.bytes.length <= SEND_PREVIEW_BYTES ? f.bytes : f.bytes.slice(0, SEND_PREVIEW_BYTES);
              const clipped = f.len > shown.length;
              return (
                <div
                  className="dump-row"
                  key={f.id}
                  data-selected={rowMenu.selected === f.id ? "true" : undefined}
                  onClick={() => rowMenu.select(f.id)}
                  onDoubleClick={() => void inspect(loadSentFrame(f))}
                  onContextMenu={(event) => {
                    // 菜单打开时立即留住完整快照，避免等待操作期间被后续发送覆盖。
                    const pending = loadSentFrame(f);
                    void pending.catch(() => {});
                    rowMenu.open(event, f.id, async () => frameHex((await pending).bytes), {
                      label: "查看完整数据",
                      run: () => inspect(pending),
                    });
                  }}
                >
                  <span className="dump-line">{f.lineNo}</span>
                  <span className="dump-hex">
                    {previewHex(shown, f.spans)}
                    {clipped && (
                      <button
                        className="dump-expand"
                        title="查看完整数据"
                        onClick={() => void inspect(loadSentFrame(f))}
                      >
                        … 查看全部
                      </button>
                    )}
                  </span>
                  <span className="dump-ascii">
                    {shown.map(ascii).join("")}
                    {clipped ? "…" : ""}
                  </span>
                  <span className="dump-len">{f.len} B</span>
                </div>
              );
            })}
          </div>
        )}
      </OverlayScrollArea>
      {rowMenu.menu}
      {detail && <FrameDetail frame={detail} onClose={() => { inspectVersion.current++; setDetail(null); }} />}
    </PreviewPanel>
  );
}
