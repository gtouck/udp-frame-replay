import { useRef } from "react";

interface Props {
  vertical?: boolean;
  label: string;
  controls: string;
  value: number;
  min: number;
  max: number;
  onResize: (value: number, keyboard: boolean) => void;
}

export default function Separator({ vertical = false, label, controls, value, min, max, onResize }: Props) {
  const drag = useRef<{ id: number; offset: number } | null>(null);
  const coordinate = (event: React.PointerEvent) => vertical ? event.clientX : event.clientY;

  return (
    <div
      className="workspace-divider"
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-controls={controls}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} 像素`}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, offset: coordinate(event) - value };
      }}
      onPointerMove={(event) => {
        if (drag.current?.id === event.pointerId) onResize(coordinate(event) - drag.current.offset, false);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 48 : 12;
        const next = {
          [vertical ? "ArrowLeft" : "ArrowUp"]: value - step,
          [vertical ? "ArrowRight" : "ArrowDown"]: value + step,
          Home: min,
          End: max,
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        onResize(next, true);
      }}
    />
  );
}
