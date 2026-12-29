import { type JcsValue, parseBindAddr, wireStr } from "@capcli/protocol";
import { normalizeBindAddr } from "./addr.core.js";
import type { McpHttpAddr } from "./mcp.types.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

export function parseMcpHttpAddr(rawAddr: string): McpHttpAddr {
  const normalized = normalizeBindAddr("--mcp-addr", rawAddr);
  const parsed = parseBindAddr(normalized, { allowZeroPort: true });
  return { hostname: parsed.hostname, port: parsed.port };
}

const TLS_WIRE_KEYS = ["rpc_tls_cert", "rpc_tls_key", "rpc_tls_ca"] as const;

export function rpcTlsOptionsFromWire(wire: Readonly<Record<string, JcsValue>>): RpcTlsFlagOptions | undefined {
  const [cert, key, ca] = TLS_WIRE_KEYS.map((wireKey) => wireStr(wire, wireKey));
  const allowPlaintextNonLoopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allowPlaintextNonLoopback === undefined) return undefined;
  return { cert, key, ca, allowPlaintextNonLoopback };
}
