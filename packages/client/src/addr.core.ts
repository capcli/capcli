import { type JcsValue, contractError, parseBindAddr, wireStr } from "@capcli/protocol";
import type { McpHttpAddr } from "./mcp.types.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

function parseBind(flag: "--webhook-addr" | "--mcp-addr", raw: string): { readonly hostname: string; readonly port: number } {
  const hint = `expected host:port with port 0..65535 (0 = ephemeral) for ${flag}; no scheme, path, query, fragment, or credentials`;
  if (!/^([^/:\s?#]+:\d+|:\d+|\[[^\]]+\]:\d+)$/.test(raw)) throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  let parsed: ReturnType<typeof parseBindAddr>;
  try {
    parsed = parseBindAddr(raw, { allowZeroPort: true });
  } catch {
    throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  }
  if (parsed.path !== "/") throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  return { hostname: parsed.hostname, port: parsed.port };
}

export function normalizeBindAddr(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
  const parsed = parseBind(flag, raw);
  return `${parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname}:${parsed.port}`;
}

export function parseMcpHttpAddr(rawAddr: string): McpHttpAddr {
  return parseBind("--mcp-addr", rawAddr);
}

export function rpcTlsOptionsFromWire(wire: Readonly<Record<string, JcsValue>>): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allow_plaintext_nonloopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allow_plaintext_nonloopback === undefined) return undefined;
  return { cert, key, ca, allow_plaintext_nonloopback };
}
