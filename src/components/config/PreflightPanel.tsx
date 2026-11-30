import { useEffect, useRef } from "react";
import type { ProblemLocation } from "../../api";
import { useStore } from "../../store";
import { targetId } from "./PreflightTarget";

export default function PreflightPanel({ locate }: { locate: (at: ProblemLocation) => void }) {
  const problems = useStore((s) => s.problems);
  const details = useRef<HTMLDetailsElement>(null);
  const errors = problems.filter((p) => p.severity === "error").length;
  const warnings = problems.length - errors;
  const blocked = errors > 0;

  useEffect(() => {
    if (blocked && details.current) details.current.open = true;
  }, [blocked]);

  if (!problems.length) return null;
  const area = problems.every((p) => p.area === problems[0].area) ? problems[0].area : "配置预检";
  return (
    <details className="preflight" ref={details} aria-label="预检问题">
      <summary>
        <svg className="preflight-symbol" data-severity={blocked ? "error" : "warn"}
          viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          {blocked ? <circle cx="8" cy="8" r="6" /> : <path d="M8 2 15 14H1Z" strokeLinejoin="round" />}
          <path d="M8 6v3m0 1.5v1" />
        </svg>
        <strong>{area}</strong>
        <span className="preflight-counts">
          {blocked && <span data-severity="error">{errors} 项错误</span>}
          {warnings > 0 && <span data-severity="warn">{warnings} 项警告</span>}
        </span>
      </summary>
      {problems.map((p, i) => ({ p, i })).sort((a, b) =>
        Number(b.p.severity === "error") - Number(a.p.severity === "error")
      ).map(({ p, i }) => (
        <button type="button" className="problem" data-severity={p.severity}
          key={targetId(p.location) + ":" + i} onClick={() => locate(p.location)}>
          <span className="problem-area">{p.severity === "error" ? "错误" : "警告"}
            {p.area !== area && ` · ${p.area}`}
            {p.location.ruleIndex != null && ` · 第 ${p.location.ruleIndex + 1} 条`}
          </span>
          <span className="problem-msg" id={p.location.section === "file" ? `pf-file-message-${i}` : undefined}>{p.message}</span>
          <span className="problem-jump" aria-hidden="true">›</span>
        </button>
      ))}
    </details>
  );
}
