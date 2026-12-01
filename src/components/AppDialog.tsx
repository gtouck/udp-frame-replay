import { useEffect, useRef, type ReactNode, type RefObject } from "react";

export default function AppDialog({ title, label, subtitle, actions, children, onClose, dialogRef, className = "" }: {
  title: ReactNode; label: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode;
  onClose: () => void; dialogRef?: RefObject<HTMLDialogElement | null>; className?: string;
}) {
  const internal = useRef<HTMLDialogElement>(null);
  const ref = dialogRef ?? internal;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [ref]);
  return <dialog ref={ref} className={`frame-dialog ${className}`} aria-label={label}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
    }}>
    <header className="help-head">
      <div className="dialog-heading"><span className="help-title">{title}</span>
        {subtitle && <span className="dialog-subtitle">{subtitle}</span>}
      </div>
      <div className="dialog-actions">{actions}<button className="btn btn-slim" onClick={onClose} autoFocus>关闭</button></div>
    </header>
    {children}
  </dialog>;
}
