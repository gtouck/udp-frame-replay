import { Reasons, useTargetProps } from "./config/PreflightTarget";
import type { ReactNode } from "react";

interface Props {
  name: string;
  id?: string;
  open?: boolean;
  onToggle?: () => void;
  /** 钉住：常改的分组不给折叠，标题退化成一块丝印标签 */
  pinned?: boolean;
  children: ReactNode;
}

/** 配置面板分组。标题用条压体大写，仿仪器前面板的丝印标签。 */
export default function Group({
  name,
  id,
  open = true,
  onToggle,
  pinned = false,
  children,
}: Props) {
  const props = useTargetProps(id);

  if (pinned) {
    return (
      <div className="group" data-pinned="true">
        <div className="group-head" {...props} tabIndex={-1}>{name}</div>
        <Reasons id={id} />
        <div className="group-body">{children}</div>
      </div>
    );
  }

  return (
    <div className="group">
      <button
        className="group-head"
        {...props}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="group-caret">▶</span>
        {name}
      </button>
      <Reasons id={id} />
      <div hidden={!open}><div className="group-body">{children}</div></div>
    </div>
  );
}
