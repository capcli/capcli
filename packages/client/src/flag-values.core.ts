import { type CapcliVerb, type ShellInvocation, parseShellInvocation } from "@capcli/protocol";
import { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
import type { McpHttpAddr } from "./mcp.types.js";
import { parseBindAddr } from "@capcli/protocol";
import type { RpcTlsFlagOptions } from "./shell.types.js";

const normalizers: Readonly<Record<string, (value: string) => string>> = {
  "--rpc-addr": (value) => normalizeRpcAddr(value, "init"),
  "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
  "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
};

export function normalizeFlagValue(verb: CapcliVerb, spec: { readonly cliFlag: string }, value: string): string {
  void verb;
  const normalize = normalizers[spec.cliFlag];
  return normalize !== undefined ? normalize(value) : value;
}

export function extractCapcliShellArgs(
  argv: readonly string[],
  opts?: { readonly allowMissingRequired?: boolean },
): ShellInvocation {
  return parseShellInvocation(argv, {
    ...(opts?.allowMissingRequired === true ? { allowMissingRequired: true } : {}),
    normalizeFlagValue,
  });
}

export function parseMcpHttpAddr(rawAddr: string): McpHttpAddr {
  const normalized = normalizeBindAddr("--mcp-addr", rawAddr);
  const parsed = parseBindAddr(normalized, { allowZeroPort: true });
  return { hostname: parsed.hostname, port: parsed.port };
}

const wireStr = (wire: Record<string, unknown>, key: string): string | undefined =>
  typeof wire[key] === "string" && (wire[key] as string).length > 0 ? (wire[key] as string) : undefined;

export function rpcTlsOptionsFromWire(wire: Record<string, unknown>): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allowPlaintextNonLoopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allowPlaintextNonLoopback === undefined) return undefined;
  return { cert, key, ca, allowPlaintextNonLoopback };
}
