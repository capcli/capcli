import {
  BANNED_FLAGS,
  type CapcliVerb,
  type CliFlagSpec,
  type OutputFormat,
  createCapcliError,
  isOutputFormat,
  parseBindAddrCore,
  validateCliFlagValue,
  validateUpTlsCore,
} from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";
import type { McpHttpOptions } from "@dyffr/mcp";
import { normalizeBindAddr, normalizeRpcAddr } from "./addr.core.js";
import type { RpcTlsFlagOptions } from "./shell.types.js";

export function validateFlagValue(verb: CapcliVerb, spec: CliFlagSpec, val: string): string {
  const validated = validateCliFlagValue(spec, val, verb);
  const normalized = Array.isArray(validated) ? validated.join(",") : String(validated);
  const normalizers: Readonly<Record<string, (value: string) => string>> = {
    "--rpc-addr": (value) => normalizeRpcAddr(value, "init"),
    "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
    "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
  };
  const normalize = normalizers[spec.cliFlag];
  return normalize !== undefined ? normalize(normalized) : normalized;
}

const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

const beforeDashDash = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormat(argv: readonly string[]): OutputFormat | undefined {
  const formats: OutputFormat[] = [];
  const scanned = beforeDashDash(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    let raw: string | undefined;
    if (token === "--format") raw = scanned[idx + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== undefined && isOutputFormat(raw)) formats.push(raw);
  }
  if (formats.length > 1 && formats.includes("json")) return "json";
  return formats[0];
}

export const wantsVersion = (argv: readonly string[]): boolean =>
  beforeDashDash(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlags(argv: readonly string[]): void {
  const hit = beforeDashDash(argv).find((t) => BANNED_FLAGS.includes(flagNameOf(t)));
  if (hit !== undefined)
    throw createCapcliError("E_BANNED_FLAG", `banned flag ${flagNameOf(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`);
}

export function parseMcpHttpAddr(rawAddr: string): McpHttpOptions {
  const normalized = normalizeBindAddr("--mcp-addr", rawAddr);
  const parsed = parseBindAddrCore(normalized, { allowZeroPort: true });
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

export function validateUpTls(wire: JsonObject): void {
  validateUpTlsCore(wire);
}
