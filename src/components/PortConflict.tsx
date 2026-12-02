import { createContext, useContext } from "react";

export type PortFilter = { protocol: "UDP" | "TCP"; port: number };
export const PortLookup = createContext<((filter: PortFilter) => void) | null>(null);

export function PortConflict({ message }: { message?: string | null }) {
  const inspect = useContext(PortLookup);
  const match = message?.match(/本地 (UDP|TCP) 端口 (\d+) 已被占用/);
  if (!inspect || !match) return null;
  return <button type="button" className="btn btn-slim port-lookup" onClick={() =>
    inspect({ protocol: match[1] as PortFilter["protocol"], port: Number(match[2]) })
  }>查看占用进程</button>;
}
