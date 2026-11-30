import { useEffect, useId, useRef, useState } from "react";
import { applyTheme, GLASS_TINTS, persistTheme, readGlassTint, readTheme, selectGlassTint, THEMES, type Theme } from "../theme";

export default function ThemeToggle() {
  const [theme, setTheme] = useState(readTheme);
  const [tint, setTint] = useState(readGlassTint);
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const current = THEMES.find(({ id }) => id === theme)!;

  useEffect(() => {
    if (!open) return;
    wrapper.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    function dismiss(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function choose(id: Theme) {
    applyTheme(id);
    persistTheme(id);
    setTheme(id);
    close();
  }

  return (
    <div className="theme-picker" ref={wrapper} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button className="btn theme-trigger" type="button" ref={trigger}
        aria-label={`界面主题，当前为${current.label}`} title="切换界面主题"
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(!open)} onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}>
        <span className="theme-chip" data-sample={theme} aria-hidden="true" />
        主题<span className="theme-chevron" aria-hidden="true" />
      </button>
      {open && <div className="theme-menu" role="menu" aria-label="界面主题" id={menuId}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            close();
            return;
          }
          const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = { ArrowDown: (index + 1) % items.length, ArrowUp: (index + items.length - 1) % items.length,
            Home: 0, End: items.length - 1 }[event.key];
          if (next !== undefined) {
            event.preventDefault();
            items[next].focus();
          }
        }}>
        {THEMES.map(({ id, label }) => (
          <button key={id} type="button" role="menuitemradio" aria-checked={id === theme}
            tabIndex={-1} onClick={() => choose(id)}>
            <span className="theme-chip" data-sample={id} aria-hidden="true" />
            {label}<span className="theme-check" aria-hidden="true">{id === theme && "✓"}</span>
          </button>
        ))}
        {theme === "glass" && <div className="glass-tints" role="group" aria-label="玻璃色调">
          <span aria-hidden="true">玻璃色调</span>
          {GLASS_TINTS.map(({ id, label }) => (
            <button key={id} type="button" role="menuitemradio" tabIndex={-1}
              aria-checked={id === tint} onClick={() => {
                selectGlassTint(id);
                setTint(id);
              }}>{label}</button>
          ))}
        </div>}
      </div>}
    </div>
  );
}
