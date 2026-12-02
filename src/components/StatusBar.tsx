import { PortConflict } from "./PortConflict";
import { useId } from "react";
import { formatBytes, formatCount, formatRate, formatUs } from "../api";
import { useStore } from "../store";
import TimingTape from "./TimingTape";
import RateCurve from "./RateCurve";

const LAMP_TEXT = {
  idle: "空闲",
  running: "运行中",
  paused: "已暂停",
  stopping: "停止中",
  finished: "已完成",
};

type Metric = { label: string; value: string; description?: string };

function Readout({ label, value, description }: Metric) {
  return (
    <span className="readout" title={description ? `${value} · ${description}` : value}>
      <span className="readout-key">{label}</span>
      <span className="readout-value">{value}</span>
    </span>
  );
}

function MetricList({ items }: { items: Metric[] }) {
  return (
    <dl className="status-metrics">
      {items.map(({ label, value, description }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
          {description && <dd className="metric-description">{description}</dd>}
        </div>
      ))}
    </dl>
  );
}

export default function StatusBar() {
  const file = useStore((s) => s.file);
  const engine = useStore((s) => s.engine);
  const rate = useStore((s) => s.rate);
  const payloadMbps = useStore((s) => s.payloadMbps);
  const target = useStore((s) => s.target);
  const notice = useStore((s) => s.notice);
  const groups = useStore((s) => s.errorGroups);
  const statsId = useId();
  const noticeId = useId();
  const state = engine?.state ?? "idle";
  const address = target.mode === "tcpServer" ? target.bindAddr || "0.0.0.0" : target.mode === "multicast" ? target.group : target.host;
  const targetText = engine?.targetDesc || `${address}:${target.port}`;
  const issues = engine
    ? [
        {
          label: "缓冲满丢弃",
          count: engine.droppedBufferFull,
          description: "发送缓冲已满而丢弃的帧数。",
        },
        {
          label: "跳过",
          count: engine.skippedLines,
          description: "解析失败而跳过的行数。",
        },
        {
          label: "修改未生效",
          count: engine.mutationIssues,
          description: "偏移越界或区间冲突而跳过的规则次数，帧继续发送。",
        },
        {
          label: "超长",
          count: engine.oversize,
          description: "超过 UDP 单包上限而跳过的帧数。",
        },
        {
          label: "端口不可达",
          count: engine.refused,
          description: "收到端口不可达错误的次数，请检查对端监听端口。",
        },
        {
          label: "发送错误",
          count: engine.ioErrors,
          description: "其他套接字发送失败次数，具体原因可查日志。",
        },
      ]
    : groups.map((g) => ({
        label: g.message,
        count: g.count,
        description: "文件中出现此解析错误的行数。",
      }));
  const activeIssues = issues.filter((item) => item.count > 0);
  const issueLabel = activeIssues.length ? `异常 ${activeIssues.length} 类` : "无异常";
  const stats = engine
    ? [
        { label: "已发", value: formatCount(engine.sentFrames) },
        engine.targetKbps ? {
          label: "目标带宽", value: `${engine.targetKbps / 1000} Mbps`,
        } : {
          label: "抖动",
          value: `p50 ${formatUs(engine.jitterP50Us)} · p99 ${formatUs(engine.jitterP99Us)}`,
          description: "实际帧间隔相对目标的偏差。",
        },
        {
          label: "已筛掉",
          value: formatCount(engine.filteredOut),
          description: "解析成功，但未满足筛选规则的行数。",
        },
      ]
    : file
      ? [
          { label: "行数", value: formatCount(file.lineCount) },
          { label: "大小", value: formatBytes(file.sizeBytes) },
          { label: "索引", value: formatBytes(file.indexMemoryBytes) },
        ]
      : [{ label: "文件", value: "未打开" }];

  return (
    <footer className="status" aria-label="回放状态">
      <div className="lamp" data-state={state}>
        <span className="lamp-dot" />
        <span>{engine?.waitingForClient ? "等待客户端" : LAMP_TEXT[state]}</span>
      </div>
      <span className="status-target" title={targetText}>
        <span className="readout-key">目标</span>
        <span className="status-clip">{targetText}</span>
      </span>
      {notice && (
        <>
          <button
            className="status-notice"
            popoverTarget={noticeId}
            data-alert={notice.level === "error"}
            title={notice.text}
          >
            提示 <span className="status-clip">{notice.text}</span>
          </button>
          <section
            className="status-panel"
            popover="auto"
            id={noticeId}
            aria-label="提示全文"
            tabIndex={0}
          >
            <h2>提示全文</h2>
            <p>{notice.text}</p><PortConflict message={notice.text}/>
          </section>
        </>
      )}
      <Readout
        label={engine?.targetKbps ? "载荷带宽" : "速率"}
        value={engine?.targetKbps ? `${Number(payloadMbps.toFixed(3))} Mbps` : engine ? `${formatRate(rate)}/s` : "—"}
        description={engine?.targetKbps ? "按成功发送的载荷字节数统计。" : "实测平均发送速率，每秒刷新一次，低速时统计窗口最长为 5 秒。"}
      />
      <RateCurve direction="sender" />
      {engine && !engine.targetKbps && <TimingTape samples={engine.recentIntervals} targetUs={engine.intervalUs} />}
      <span className="status-secondary">
        {stats.map((item) => item.label === "抖动" && engine ? (
          <span className="readout" key={item.label} title={`${item.value} · ${item.description}`}>
            <span className="readout-key">抖动</span>
            {([["p50", engine.jitterP50Us], ["p99", engine.jitterP99Us]] as const).map(([label, us]) => (
              <span key={label} className="jitter-value">{label} <span>{formatUs(us)}</span></span>
            ))}
          </span>
        ) : <Readout key={item.label} {...item} />)}
      </span>
      <button
        className="status-summary"
        popoverTarget={statsId}
        data-alert={activeIssues.length > 0}
        title="查看异常分类和完整统计"
      >
        <span className="summary-state">{issueLabel}</span>
        <span>统计</span><span className="summary-caret" aria-hidden="true" />
      </button>
      <section
        className="status-panel"
        popover="auto"
        id={statsId}
        aria-label="回放统计"
        tabIndex={0}
      >
        <h2>回放统计 <span className="panel-state" data-alert={activeIssues.length > 0}>{issueLabel}</span></h2>
        <MetricList items={[{ label: "目标", value: targetText }, ...stats]} />
        {activeIssues.length > 0 && <>
          <h2>异常分类</h2>
          <MetricList
            items={activeIssues.map(({ count, ...item }) => ({
              ...item,
              value: formatCount(count),
            }))}
          />
        </>}
      </section>
    </footer>
  );
}
