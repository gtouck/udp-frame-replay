const KEY = "udp-frame-replay.workspace.v1";

export const DIVIDER = 8;
export const LOG_HEADER = 34;
export const LOG_MIN = 84;
export const PANEL_MIN = 100;
export const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

const defaults = {
  configWidth: 330,
  configCollapsed: false,
  sourceShare: 1.35 / 2.35,
  logShare: 0.2,
  logExpanded: false,
};

export type Preferences = typeof defaults;

export function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    const ratio = (value: unknown, fallback: number) =>
      typeof value === "number" && value > 0 && value < 1 ? value : fallback;
    return {
      configWidth: Number.isFinite(saved?.configWidth) && saved.configWidth > 0
        ? saved.configWidth : defaults.configWidth,
      configCollapsed: saved?.configCollapsed === true,
      sourceShare: ratio(saved?.sourceShare, defaults.sourceShare),
      logShare: ratio(saved?.logShare, defaults.logShare),
      logExpanded: saved?.logExpanded === true,
    };
  } catch {
    return defaults;
  }
}

export function savePreferences(prefs: Preferences) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用时仍可调整当前窗口。
  }
}

export function panelSizes(height: number, prefs: Preferences, expanded: boolean) {
  const total = Math.max(2 * PANEL_MIN + LOG_MIN, height - 2 * DIVIDER);
  const log = expanded ? clamp(Math.round(total * prefs.logShare), LOG_MIN, total - 2 * PANEL_MIN) : LOG_HEADER;
  const source = clamp(Math.round((total - log) * prefs.sourceShare), PANEL_MIN, total - log - PANEL_MIN);
  return { total, source, send: total - source - log, log };
}
