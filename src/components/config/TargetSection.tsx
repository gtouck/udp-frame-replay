import { useTargetProps } from "./PreflightTarget";
import { useEffect, useState } from "react";
import { networkInterfaces, type InterfaceInfo } from "../../api";
import { useStore } from "../../store";
import { Check, Field, FieldPair, NumberField, Segments, TextField } from "./Field";

export default function TargetSection() {
  const target = useStore((s) => s.target);
  const setTarget = useStore((s) => s.setTarget);
  const setTargetMode = useStore((s) => s.setTargetMode);
  const lastTcpMode = useStore((s) => s.memory.tcpMode);

  const [ifaces, setIfaces] = useState<InterfaceInfo[]>([]);
  useEffect(() => {
    networkInterfaces().then(setIfaces).catch(() => setIfaces([]));
  }, []);

  const server = target.mode === "tcpServer";
  const tcp = server || target.mode === "tcp";
  const bindProps = useTargetProps("pf-target-bindAddr");
  const bindAddr = target.bindAddr ?? "";
  const configuredBindMissing =
    bindAddr !== "" && !ifaces.some((iface) => iface.ip === bindAddr);

  return (
    <>
      <Segments
        value={server ? "tcp" : target.mode}
        onChange={mode => setTargetMode(mode === "tcp" ? (tcp ? target.mode : lastTcpMode ?? "tcp") : mode)}
        options={[
          { value: "unicast", label: "单播" },
          { value: "multicast", label: "组播" },
          { value: "tcp", label: "TCP" },
        ]}
      />

      {tcp && <Field label="TCP 角色"><Segments value={server ? "server" : "client"}
        onChange={role => setTargetMode(role === "server" ? "tcpServer" : "tcp")}
        options={[{value:"client", label:"客户端"}, {value:"server", label:"服务端"}]}/></Field>}

      {/* 目标地址和端口一行，本机地址和端口一行 —— 上下对着看 */}
      {!server && <FieldPair split="addr">
        {target.mode !== "multicast" ? (
          <TextField
            id="pf-target-host"
            label="目标 IP"
            value={target.host}
            onChange={(host) => setTarget({ host } as never)}
            placeholder="127.0.0.1"
          />
        ) : (
          <TextField
            id="pf-target-group"
            label="组播 IP"
            value={target.group}
            onChange={(group) => setTarget({ group } as never)}
            placeholder="239.255.0.1"
          />
        )}

        <NumberField
          label="端口"
          value={target.port}
          min={1}
          max={65535}
          onChange={(port) => setTarget({ port } as never)}
        />
      </FieldPair>}

      <FieldPair split="addr">
        <Field label="本地 IP" htmlFor={bindProps.id}>
          <select
            {...bindProps}
            className="select"
            value={bindAddr}
            onChange={(e) => setTarget({ bindAddr: e.target.value || null })}
          >
            <option value="">{server ? "全部本地 IPv4 地址" : "自动"}</option>
            {configuredBindMissing && (
              <option value={bindAddr}>{bindAddr}（当前未检测到）</option>
            )}
            {ifaces.map((iface) => (
              <option key={`bind-${iface.name}-${iface.ip}`} value={iface.ip}>
                {iface.name} · {iface.ip}
                {iface.isLoopback ? "（回环）" : ""}
              </option>
            ))}
          </select>
        </Field>

        <NumberField
          id="pf-target-bindPort"
          label={server ? "监听端口" : "端口"}
          value={server ? target.port : target.bindPort ?? 0}
          min={server ? 1 : 0}
          max={65535}
          onChange={(v) => setTarget(server ? {port:v} : { bindPort: v || null })}
        />
      </FieldPair>

      {/* 出站网卡不再单独选：本地 IP 选了哪张网卡，组播就从哪张发出去 */}
      {target.mode === "multicast" && (
        <>
          <NumberField
            id="pf-target-ttl"
            label="TTL"
            value={target.ttl}
            min={1}
            max={255}
            onChange={(ttl) => setTarget({ ttl } as never)}
          />

          <Check
            label="本机也收到自己发的包"
            checked={target.loopback}
            onChange={(loopback) => setTarget({ loopback } as never)}
          />
        </>
      )}
    </>
  );
}
