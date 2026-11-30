import { useState } from "react";
import { flushSync } from "react-dom";
import type { ProblemLocation } from "../api";
import { targetId } from "./config/PreflightTarget";
import "./preflight.css";
import FilterSection from "./config/FilterSection";
import MutateSection from "./config/MutateSection";
import PreflightPanel from "./config/PreflightPanel";
import ProfileSection from "./config/ProfileSection";
import PacingSection from "./config/PacingSection";
import ParseSection from "./config/ParseSection";
import TargetSection from "./config/TargetSection";
import Group from "./Group";
import OverlayScrollArea from "./OverlayScrollArea";

export default function ConfigPanel() {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({
    pacing: true, parse: true, filter: true,
  });
  function group(section: string) {
    return {
      id: "pf-" + section,
      open: !!expanded[section],
      onToggle: () => setExpanded((prev) => ({ ...prev, [section]: !prev[section] })),
    };
  }
  function locate(at: ProblemLocation) {
    flushSync(() => setExpanded((prev) => ({ ...prev, [at.section]: true })));
    const element = document.getElementById(targetId(at))
      ?? document.getElementById(targetId({ ...at, field: null }))
      ?? document.getElementById("pf-" + at.section);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return (
    <aside className="config">
      {/* 发送目标最常改：钉在面板顶上，不折叠也不跟着滚 */}
      <Group name="发送目标" id="pf-target" pinned>
        <TargetSection />
      </Group>

      <OverlayScrollArea className="config-scroll">
        <PreflightPanel locate={locate} />

        <Group name="节奏控制" {...group("pacing")}>
          <PacingSection />
        </Group>

        <Group name="解析规则" {...group("parse")}>
          <ParseSection />
        </Group>

        <Group name="筛选规则" {...group("filter")}>
          <FilterSection />
        </Group>

        <Group name="修改规则" {...group("mutate")}>
          <MutateSection />
        </Group>

        <Group name="配置档" {...group("profile")}>
          <ProfileSection />
        </Group>
      </OverlayScrollArea>
    </aside>
  );
}
