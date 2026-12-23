import { type CapcliVerb, type CliFlagSpec, isArrayOf, parseBindAddr, validateCliFlagValue } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";
import { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
import type { McpHttpAddr } from "./mcp.types.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

export function validateFlagValue(verb: CapcliVerb, spec: CliFlagSpec, val: string): string {
  const validated = validateCliFlagValue(spec, val, verb);
  const normalized = isArrayOf(validated) ? validated.join(",") : String(validated);
  const normalizers: Readonly<Record<string, (value: string) => string>> = {
    "--rpc-addr": (value) => normalizeRpcAddr(value, "init"),
    "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
    "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
  };
  const normalize = normalizers[spec.cliFlag];
  return normalize !== undefined ? normalize(normalized) : normalized;
}

export function parseMcpHttpAddr(rawAddr: string): McpHttpAddr {
  const normalized = normalizeBindAddr("--mcp-addr", rawAddr);
  const parsed = parseBindAddr(normalized, { allowZeroPort: true });
  return { hostname: parsed.hostname, port: parsed.port };
}

const wireStr = (wire: JsonObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;

export function rpcTlsOptionsFromWire(wire: JsonObject): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allowPlaintextNonLoopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allowPlaintextNonLoopback === undefined) return undefined;
  return { cert, key, ca, allowPlaintextNonLoopback };
}
