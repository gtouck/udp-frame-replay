import { useLayoutEffect, useRef } from "react";
import { preflightCheck } from "./api";
import { useStore } from "./store";

/** 配置改动后的静默期。边打字边校验会闪个不停，也没必要。 */
const DEBOUNCE_MS = 350;

/**
 * 配置变动时预检。
 *
 * 问题在按下「开始发送」之前就摆出来 —— 一次列全，而不是报第一个就停，
 * 免得来回改好几轮。
 */
export function usePreflight() {
  const parse = useStore((s) => s.parse);
  const filter = useStore((s) => s.filter);
  const mutate = useStore((s) => s.mutate);
  const target = useStore((s) => s.target);
  const pacing = useStore((s) => s.pacing);
  const file = useStore((s) => s.file);
  const setProblems = useStore((s) => s.setProblems);
  const previousMode = useRef(target.mode);

  useLayoutEffect(() => {
    let alive = true;
    const switched = previousMode.current !== target.mode;
    previousMode.current = target.mode;
    if (switched) {
      // 模式改变后，在绘制前撤下旧目标的问题，其余分组的提示仍然有效。
      const { problems } = useStore.getState();
      if (problems.some(p => p.location.section === "target")) {
        setProblems(problems.filter(p => p.location.section !== "target"));
      }
    }
    const id = setTimeout(() => {
      preflightCheck({ parse, filter, mutate, target, pacing })
        .then((p) => {
          if (alive) setProblems(p);
        })
        .catch(() => {
          /* 应用退出途中可能失败，忽略 */
        });
    }, switched ? 0 : DEBOUNCE_MS);

    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [parse, filter, mutate, target, pacing, file, setProblems]);
}
