export const THEMES = [
  { id: "light", label: "亮色" },
  { id: "dark", label: "暗色" },
  { id: "win98", label: "Windows 98" },
  { id: "scope", label: "台式示波器" },
  { id: "ledger", label: "工程记录纸" },
  { id: "proof", label: "套色校样" },
  { id: "glass", label: "液态玻璃" },
] as const;

export type Theme = (typeof THEMES)[number]["id"];

export const THEME_CHANGE_EVENT = "app-theme-change";

const STORAGE_KEY = "udp-frame-replay.theme";
const TINT_KEY = "udp-frame-replay.glass-tint";
export const GLASS_TINTS = [
  { id: "clear", label: "清透" },
  { id: "sand", label: "暖砂" },
  { id: "sage", label: "鼠尾草" },
] as const;
export type GlassTint = (typeof GLASS_TINTS)[number]["id"];

export function readGlassTint(): GlassTint {
  try {
    const stored = localStorage.getItem(TINT_KEY);
    return GLASS_TINTS.find(({ id }) => id === stored)?.id ?? "clear";
  } catch {
    return "clear";
  }
}

export function selectGlassTint(tint: GlassTint) {
  document.documentElement.dataset.glassTint = tint;
  try {
    localStorage.setItem(TINT_KEY, tint);
  } catch {
    // 当前会话仍保留用户选择。
  }
}

export function readTheme(): Theme {
  // 指定样式的开发预览链接只覆盖首次显示，不改写用户偏好。
  const preview = THEMES.find(({ id }) => id === document.documentElement.dataset.previewTheme);
  if (preview) return preview.id;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return THEMES.find(({ id }) => id === stored)?.id ?? "light";
  } catch {
    return "light";
  }
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
}

export function persistTheme(theme: Theme) {
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // WebView 禁用存储时仍允许本次会话切换主题。
  }
}
