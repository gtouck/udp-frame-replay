import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { useState, useEffect, memo } from "react";
import { version as appVersion } from "../../src-tauri/tauri.conf.json";
import {
  closeFile,
  guessParse,
  openFile,
  pauseSend,
  resumeSend,
  startSend,
  stepSend,
  stopSend,
} from "../api";
import { dropRecentFile, pushRecentFile, readRecentFiles } from "../session";
import { configOf, hasBlockingProblem, isActive, useStore } from "../store";
import HelpOverlay from "./HelpOverlay";
import ThemeToggle from "./ThemeToggle";
import WindowControls from "./WindowControls";

const appIcon = new URL("../../src-tauri/icons/32x32.png", import.meta.url).href;

/** 路径拆成目录与文件名两段：目录可以省略，文件名永远完整可见。 */
const cut = (p: string) => Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
const dirOf = (p: string) => (cut(p) < 0 ? "" : p.slice(0, cut(p) + 1));
const baseOf = (p: string) => (cut(p) < 0 ? p : p.slice(cut(p) + 1));

const pages = { send: "回放发送", receive: "接收监测", probe: "网络诊断", debug: "网络调试", serial: "串口调试" } as const;
export type ToolPage = keyof typeof pages;
const toolPages = Object.keys(pages) as ToolPage[];
const serialPriority = new Set(["串口故障", "定时停止中", "定时发送中"]);

const ToolNavigation = memo(function ToolNavigation({page, onNavigate, serialActivity}: {
  page: ToolPage; onNavigate: (page: ToolPage) => void; serialActivity: string | null;
}) {
  const replay = useStore(s => s.engine?.waitingForClient ? "待连接" :
    s.engine?.state==="running" ? "回放中" : s.engine?.state==="paused" ? "已暂停" : "");
  const [[receive,debug], setActivity] = useState<[string|null,string|null]>([null,null]);
  useEffect(() => {
    let alive=true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next=await invoke<[string|null,string|null]>("tool_activity");
        if(alive) setActivity(old=>old[0]===next[0] && old[1]===next[1] ? old : next);
      } catch { /* 下一轮重新读取后台状态。 */ }
      if(alive) timer=setTimeout(refresh,800);
    }
    void refresh();
    return ()=>{alive=false;clearTimeout(timer);};
  },[]);
  const activity={send:replay,receive,probe:null,debug,serial:serialActivity};
  const background = toolPages.filter(key => key !== page && activity[key]);
  const highlighted = serialActivity && serialPriority.has(serialActivity) && background.includes("serial")
    ? "serial" : background[0];
  const otherCount = background.length - 1;
  return <nav className="bar-title tool-nav" aria-label="工具">
    <div className="tool-tabs">{toolPages.map(k=><button type="button" key={k} aria-label={pages[k]}
      aria-describedby={activity[k] ? "tool-activity-" + k : undefined}
      aria-pressed={page===k} onClick={()=>onNavigate(k)}>
      {pages[k]}{activity[k] && <small id={"tool-activity-" + k}>{activity[k]}</small>}
    </button>)}</div>
    <div className="tool-compact"><select className="select" aria-label="切换模块" value={page}
      onChange={e=>onNavigate(e.target.value as ToolPage)}>
      {toolPages.map(k=><option key={k} value={k}>{pages[k]}{activity[k] ? " · "+activity[k] : ""}</option>)}
    </select>
    {highlighted && <span className="tool-background" role="status" aria-label="后台模块活动">
      <small className="tool-background-label" title={pages[highlighted] + " · " + activity[highlighted]}>
        {activity[highlighted]}
      </small>
      {otherCount > 0 && <small className="tool-background-count" aria-label={"另有 " + otherCount + " 个模块活动"}>+{otherCount}</small>}
    </span>}</div>
  </nav>;
});

export default function ChromeBar({ page, onNavigate, serialActivity }: {
  page: ToolPage;
  onNavigate: (page: ToolPage) => void;
  serialActivity: string | null;
}) {
  const file = useStore((s) => s.file);
  const setFile = useStore((s) => s.setFile);
  const setNotice = useStore((s) => s.setNotice);
  const setParse = useStore((s) => s.setParse);
  const engine = useStore((s) => s.engine);
  const parse = useStore((s) => s.parse);
  const problems = useStore((s) => s.problems);

  const [recent, setRecent] = useState(readRecentFiles);
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  const [starting,setStarting]=useState(false);
  const active = isActive(engine);
  const blocked = hasBlockingProblem(problems);
  const fileReasons = problems.flatMap((p, i) =>
    p.location.section === "file" ? [`pf-file-message-${i}`] : []
  ).join(" ");
  const paused = engine?.state === "paused";
  const finished = engine?.state === "finished";

  async function load(path: string) {
    try {
      setFile(await openFile(path));
      setRecent(pushRecentFile(path));
      setNotice(null);
    } catch (e) {
      setFile(null);
      setRecent(dropRecentFile(path));
      setNotice(String(e));
      return;
    }

    // 换了文件就重推一次：新数据的格式未必和上一份一样，
    // 留着上一份的规则更容易让人对着一屏报错发愣。推测失败不该影响
    // 「文件已经打开」这个事实，所以单独兜错。
    try {
      const guess = await guessParse(parse);
      if (guess) {
        setParse(guess.config);
        setNotice(guess.summary, "info");
      }
    } catch {
      /* 文件刚被关掉之类，静默放弃 */
    }
  }

  async function pickFile() {
    if (active || starting) return;
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: "数据文件", extensions: ["txt", "log", "dat", "asc", "csv"] },
        { name: "全部文件", extensions: ["*"] },
      ],
    });
    if (typeof picked !== "string") return;
    await load(picked);
  }

  async function unload() {
    await closeFile();
    setFile(null);
    setNotice(null);
  }

  async function start() {
    if(starting) return;
    setStarting(true);
    try {
      await startSend(configOf(useStore.getState()));
      setNotice(null);
    } catch (e) {
      setNotice(String(e));
    } finally {setStarting(false);}
  }

  return (
    <header className="bar" data-tauri-drag-region>
      <button
        className="help-btn"
        type="button"
        aria-label="快速上手"
        title="快速上手"
        onClick={() => setHelpOpen(true)}
      >
        ?
      </button>
      <ThemeToggle />
      <WindowControls />
      <img
        className="bar-icon"
        src={appIcon}
        alt=""
        draggable={false}
        data-tauri-drag-region
      />
      <ToolNavigation page={page} onNavigate={onNavigate} serialActivity={serialActivity}/>
      <span className="bar-version" data-tauri-drag-region>
        v{appVersion}
      </span>

      {page !== "send" ? <span className="bar-path" data-tauri-drag-region /> : <>
      <span
        className="bar-path"
        data-empty={file ? undefined : "true"}
        data-tauri-drag-region
      >
        {file ? (
          <>
            <span className="bar-dir" data-tauri-drag-region>
              {dirOf(file.path)}
            </span>
            <span className="bar-file" data-tauri-drag-region>
              {baseOf(file.path)}
            </span>
          </>
        ) : (
          "未打开文件"
        )}
      </span>

      <div className="bar-group">
        <button
          id="pf-file-open"
          className="btn"
          onClick={pickFile}
          disabled={starting || (active && !fileReasons)}
          aria-disabled={active || starting}
          aria-describedby={fileReasons || undefined}
        >
          打开文件
        </button>

        {/* 同一批数据往往要反复回放，省掉每次翻目录 */}
        {recent.length > 0 && (
          <div className="recent">
            <button
              className="btn recent-btn"
              onClick={() => setMenuOpen((o) => !o)}
              disabled={active || starting}
              aria-expanded={menuOpen}
              aria-label="最近打开的文件"
              title="最近打开的文件"
            >
              <svg viewBox="0 0 20 20" aria-hidden>
                <path d="M2.5 10a7.5 7.5 0 1 0 7.5-7.5 8.1 8.1 0 0 0-5.62 2.28L2.5 6.67" />
                <path d="M2.5 2.5v4.17h4.17" />
                <path d="M10 5.83V10l3.33 1.67" />
              </svg>
            </button>

            {menuOpen && (
              <>
                <div className="recent-shade" onClick={() => setMenuOpen(false)} />
                <ul className="recent-menu">
                  {recent.map((p) => (
                    <li key={p}>
                      <button
                        className="recent-item"
                        title={p}
                        onClick={() => {
                          setMenuOpen(false);
                          void load(p);
                        }}
                      >
                        <span className="recent-name">{baseOf(p)}</span>
                        <span className="recent-dir">{dirOf(p)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {file && (
          <button className="btn" onClick={unload} disabled={active || starting}>
            关闭
          </button>
        )}
      </div>

      <span className="bar-sep" aria-hidden />

      <div className="bar-group">
        {!active ? (
          <button
            className="btn"
            data-primary="true"
            onClick={start}
            disabled={starting || !file || blocked}
            title={
              !file
                ? "先打开一个数据文件"
                : blocked
                  ? "左侧配置里还有需要修正的问题"
                  : undefined
            }
          >
            {starting ? "正在启动…" : "开始发送"}
          </button>
        ) : paused ? (
          <button className="btn" data-primary="true" onClick={() => resumeSend()}>
            继续
          </button>
        ) : (
          <button className="btn" onClick={() => pauseSend()}>
            暂停
          </button>
        )}

        <button
          className="btn"
          onClick={() => stepSend()}
          disabled={!paused}
          title="暂停时逐帧放行，用来核对规则"
        >
          单步
        </button>

        <button
          className="btn"
          data-danger="true"
          onClick={() => stopSend()}
          disabled={!active && !finished}
        >
          停止
        </button>
      </div>

      </>}
      {helpOpen && <HelpOverlay onClose={() => setHelpOpen(false)} />}
    </header>
  );
}
