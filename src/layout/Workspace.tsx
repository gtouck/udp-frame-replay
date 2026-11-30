import { useEffect, useLayoutEffect, useRef, useState } from "react";
import ConfigPanel from "../components/ConfigPanel";
import SourceView from "../components/SourceView";
import SendView from "../components/SendView";
import LogView from "../components/LogView";
import { useStore } from "../store";
import Separator from "./Separator";
import { clamp, DIVIDER, LOG_HEADER, LOG_MIN, PANEL_MIN, panelSizes, readPreferences, savePreferences } from "./preferences";
import "./workspace.css";

export default function Workspace() {
  const container = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight - 66 });
  const [prefs, setPrefs] = useState(readPreferences);
  const [autoExpanded, setAutoExpanded] = useState(false);
  const sawError = useRef(false);
  const hasError = useStore((s) => s.errorGroups.length > 0 || s.logs.some((entry) => entry.level === "error"));

  useLayoutEffect(() => {
    const element = container.current!;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => savePreferences(prefs), [prefs]);
  useEffect(() => {
    if (hasError && !sawError.current) {
      sawError.current = true;
      setAutoExpanded(true);
    }
  }, [hasError]);

  const expanded = autoExpanded || prefs.logExpanded;
  const { total, source, send, log } = panelSizes(size.height, prefs, expanded);
  const maxWidth = Math.max(0, size.width - Math.min(480, size.width * 0.6) - DIVIDER);
  const minWidth = Math.min(260, maxWidth);
  const configWidth = clamp(prefs.configWidth, minWidth, maxWidth);
  const toggleLabel = prefs.configCollapsed ? "展开配置栏" : "折叠配置栏";

  function resizeSend(value: number, keyboard: boolean) {
    const pair = send + log;
    const requestedLog = pair - clamp(value, PANEL_MIN, pair - LOG_HEADER);
    // 从标题向上拖即可展开；把展开的日志拖过最小高度后收起。
    const open = keyboard && requestedLog > LOG_HEADER && requestedLog < LOG_MIN
      ? requestedLog > log
      : requestedLog >= (LOG_HEADER + LOG_MIN) / 2;
    if (open && pair - PANEL_MIN < LOG_MIN) return;
    const nextLog = open ? clamp(requestedLog, LOG_MIN, pair - PANEL_MIN) : LOG_HEADER;
    if (nextLog === log) return;
    setAutoExpanded(false);
    setPrefs((p) => ({
      ...p,
      logExpanded: open,
      logShare: open ? nextLog / total : p.logShare,
      sourceShare: source / (total - nextLog),
    }));
  }

  return (
    <main className="desktop-workspace" ref={container} style={{
      gridTemplateColumns: prefs.configCollapsed
        ? "30px minmax(0, 1fr)"
        : `${configWidth}px ${DIVIDER}px minmax(0, 1fr)`,
    }}>
      <div className="workspace-config">
        <div id="workspace-config-content" hidden={prefs.configCollapsed}><ConfigPanel /></div>
        <button className="workspace-config-toggle" title={toggleLabel} aria-label={toggleLabel}
          aria-expanded={!prefs.configCollapsed} aria-controls="workspace-config-content"
          onClick={() => setPrefs((p) => ({ ...p, configCollapsed: !p.configCollapsed }))}>
          {prefs.configCollapsed ? "›" : "‹"}
        </button>
      </div>
      {!prefs.configCollapsed && (
        <Separator vertical label="配置栏宽度" controls="workspace-config-content"
          value={configWidth} min={minWidth} max={maxWidth}
          onResize={(value) => setPrefs((p) => ({ ...p, configWidth: clamp(Math.round(value), minWidth, maxWidth) }))} />
      )}
      <div className="screens workspace-screens" style={{
        gridTemplateRows: `${source}px ${DIVIDER}px ${send}px ${DIVIDER}px ${log}px`,
      }}>
        <div className="workspace-pane" id="workspace-source"><SourceView /></div>
        <Separator label="源帧高度" controls="workspace-source" value={source} min={PANEL_MIN}
          max={source + send - PANEL_MIN} onResize={(value) => setPrefs((p) => ({
            ...p, sourceShare: clamp(value, PANEL_MIN, source + send - PANEL_MIN) / (source + send),
          }))} />
        <div className="workspace-pane" id="workspace-send"><SendView /></div>
        <Separator label="发送结果高度" controls="workspace-send" value={send} min={PANEL_MIN}
          max={send + log - LOG_HEADER} onResize={resizeSend} />
        <LogView expanded={expanded} onToggle={() => {
          setAutoExpanded(false);
          setPrefs((p) => ({ ...p, logExpanded: !expanded }));
        }} />
      </div>
    </main>
  );
}
