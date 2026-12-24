import { type CapcliVerb, type JcsValue, type ShellInvocation, parseShellInvocation } from "@capcli/protocol";
import { parseBindAddr } from "@capcli/protocol";
import { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
import type { McpHttpAddr } from "./mcp.types.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

const normalizers: Readonly<Record<string, (value: string) => string>> = {
  "--rpc-addr": (value) => normalizeRpcAddr(value, "init"),
  "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
  "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
};

function normalizeFlagValue(verb: CapcliVerb, spec: { readonly cliFlag: string }, value: string): string {
  void verb;
  const normalize = normalizers[spec.cliFlag];
  return normalize !== undefined ? normalize(value) : value;
}

export function extractCapcliShellArgs(argv: readonly string[], opts?: { readonly allowMissingRequired?: boolean }): ShellInvocation {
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

const wireStr = (wire: Readonly<Record<string, JcsValue>>, key: string): string | undefined => {
  const value = wire[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

export function rpcTlsOptionsFromWire(wire: Readonly<Record<string, JcsValue>>): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allowPlaintextNonLoopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allowPlaintextNonLoopback === undefined) return undefined;
  return { cert, key, ca, allowPlaintextNonLoopback };
}
