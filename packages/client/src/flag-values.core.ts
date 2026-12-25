import { type JcsValue, parseBindAddr } from "@capcli/protocol";
import { normalizeBindAddr } from "./addr.core.js";
import { type ShellInvocation, parseShellInvocation, wireStr } from "./cli-parse.core.js";
import type { McpHttpAddr } from "./mcp.types.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

/** Shell parse; addr-flag grammar normalizes inside `parseShellInvocation`. */
export function extractCapcliShellArgs(argv: readonly string[], opts?: { readonly allowMissingRequired?: boolean }): ShellInvocation {
  return parseShellInvocation(argv, {
    ...(opts?.allowMissingRequired === true ? { allowMissingRequired: true } : {}),
  });
}

export function parseMcpHttpAddr(rawAddr: string): McpHttpAddr {
  const normalized = normalizeBindAddr("--mcp-addr", rawAddr);
  const parsed = parseBindAddr(normalized, { allowZeroPort: true });
  return { hostname: parsed.hostname, port: parsed.port };
}

export function rpcTlsOptionsFromWire(wire: Readonly<Record<string, JcsValue>>): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allowPlaintextNonLoopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allowPlaintextNonLoopback === undefined) return undefined;
  return { cert, key, ca, allowPlaintextNonLoopback };
}
