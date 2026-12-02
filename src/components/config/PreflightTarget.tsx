import { PortConflict } from "../PortConflict";
import type { ProblemLocation } from "../../api";
import { useStore } from "../../store";

export function targetId({ section, ruleIndex, field }: ProblemLocation) {
  return ["pf", section, ruleIndex, field].filter((part) => part != null).join("-");
}

export function useTargetProps(id?: string) {
  const issues = useStore((s) => s.problems);
  const matches = id ? issues.filter((p) => targetId(p.location) === id) : [];
  return {
    id,
    "aria-invalid": matches.some((p) => p.severity === "error") || undefined,
    "aria-describedby": matches.length ? id + "-reasons" : undefined,
  };
}

export function Reasons({ id }: { id?: string }) {
  const issues = useStore((s) => s.problems);
  const matches = id ? issues.filter((p) => targetId(p.location) === id) : [];
  if (!matches.length) return null;
  return (
    <div className="preflight-reasons" id={id + "-reasons"}>
      {matches.map((p, i) => <p key={i} data-severity={p.severity}>{p.message} <PortConflict message={p.message}/></p>)}
    </div>
  );
}
