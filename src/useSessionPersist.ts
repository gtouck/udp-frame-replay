import { useEffect } from "react";
import { persistConfig } from "./session";
import { configOf, useStore } from "./store";

/** 写回间隔。输入框每敲一个字符都会改状态，不缓一下会写得过于频繁。 */
const DEBOUNCE_MS = 400;

/**
 * 把配置的每次改动写回本地，下次启动自动接上。
 *
 * 订阅整个 store 而不是逐项挂 effect —— 配置项有二十来个，
 * 漏挂一个的后果是「某个设置莫名其妙记不住」，这种 bug 很难被发现。
 *
 * 只比较配置引用，避免引擎轮询和逐字输入反复序列化整套规则。
 */
export function useSessionPersist() {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      clearTimeout(timer);
      const state = useStore.getState();
      persistConfig(configOf(state), state.savedTargets, state.memory);
    };

    const unsubscribe = useStore.subscribe((state, prev) => {
      if (state.parse === prev.parse && state.filter === prev.filter && state.mutate === prev.mutate &&
          state.target === prev.target && state.savedTargets === prev.savedTargets && state.memory === prev.memory && state.pacing === prev.pacing) return;
      clearTimeout(timer);
      timer = setTimeout(flush, DEBOUNCE_MS);
    });

    // 关窗口时 effect 的清理函数不一定跑得到，补一道
    window.addEventListener("beforeunload", flush);

    return () => {
      window.removeEventListener("beforeunload", flush);
      unsubscribe();
      flush();
    };
  }, []);
}
