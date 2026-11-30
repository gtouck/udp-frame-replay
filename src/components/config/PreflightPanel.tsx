import type { ProblemLocation } from "../../api";
import { useStore } from "../../store";
import { targetId } from "./PreflightTarget";

export default function PreflightPanel({ locate }: { locate: (at: ProblemLocation) => void }) {
  const problems = useStore((s) => s.problems);
  if (!problems.length) return null;
  return (
    <div className="preflight" role="region" aria-label="预检问题">
      {problems.map((p, i) => (
        <button type="button" className="problem" data-severity={p.severity}
          key={targetId(p.location) + ":" + i} onClick={() => locate(p.location)}>
          <span className="problem-area">{p.severity === "error" ? "错误" : "警告"} · {p.area}
            {p.location.ruleIndex != null && ` · 第 ${p.location.ruleIndex + 1} 条`}
          </span>
          <span className="problem-msg" id={p.location.section === "file" ? `pf-file-message-${i}` : undefined}>{p.message}</span>
        </button>
      ))}
    </div>
  );
}
