import { Reasons, useTargetProps } from "./PreflightTarget";
import { useId, type ReactNode } from "react";

/** 一个带丝印标签的控件行 */
export function Field({
  label,
  children,
  htmlFor,
}: {
  label: string;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      <Reasons id={htmlFor} />
    </div>
  );
}

/**
 * 两个短字段并排一行。
 * split="addr" 用于「地址 + 端口」：地址占大头，端口只留够填 5 位数。
 */
export function FieldPair({
  children,
  split,
}: {
  children: ReactNode;
  split?: "addr";
}) {
  return (
    <div className="field-pair" data-split={split}>
      {children}
    </div>
  );
}

export function TextField({
  id: suppliedId,
  label,
  value,
  onChange,
  placeholder,
  disabled,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const generatedId = useId();
  const id = suppliedId ?? generatedId;
  const props = useTargetProps(id);
  return (
    <Field label={label} htmlFor={id}>
      <input
        {...props}
        className="input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export function NumberField({
  id: suppliedId,
  label,
  value,
  onChange,
  min = 0,
  max,
  disabled,
  suffix,
}: {
  id?: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  suffix?: string;
}) {
  const generatedId = useId();
  const id = suppliedId ?? generatedId;
  const props = useTargetProps(id);
  return (
    <Field label={label} htmlFor={id}>
      <div className="input-group">
        <input
          {...props}
          className="input"
          type="number"
          min={min}
          max={max}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isNaN(n)) return;
            onChange(Math.max(min, max === undefined ? n : Math.min(max, n)));
          }}
        />
        {suffix && <span className="input-suffix">{suffix}</span>}
      </div>
    </Field>
  );
}

export function Check({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}

/** 互斥模式选择器 */
export function Segments<T extends string>({
  selectedId,
  options,
  value,
  onChange,
  disabled,
}: {
  selectedId?: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  const props = useTargetProps(selectedId);
  return (
    <>
      <div className="segments">
        {options.map((o) => (
          <button
            {...(value === o.value ? props : {})}
            key={o.value}
            className="segment"
            aria-pressed={value === o.value}
            disabled={disabled}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
      <Reasons id={selectedId} />
    </>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  return <p className="hint">{children}</p>;
}
