import type { ReactNode } from "react";

export default function PreviewPanel({ title, tools, children, className = "" }: {
  title: ReactNode; tools?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`screen ${className}`}>
    <header className="screen-head"><span className="screen-name">{title}</span>{tools}</header>
    {children}
  </section>;
}
