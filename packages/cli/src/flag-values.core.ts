import {
  BANNED_FLAGS,
  type CapcliVerb,
  type CliFlagSpec,
  type OutputFormat,
  createCapcliError,
  isOutputFormat,
  parseBindAddrCore,
} from "@capcli/protocol";
import { normalizeBindAddrCore, normalizeRpcAddrCore } from "@capcli/surface";
import type { McpHttpOptions } from "@dyffr/mcp";

const contractError = (message: string, usage?: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", message, "caller", undefined, undefined, usage);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const VALUE_RULES: Readonly<Record<string, { readonly re: RegExp; readonly hint: string }>> = {
  "--scope-key": { re: /^(\*|[A-Za-z0-9][A-Za-z0-9._-]*)$/, hint: "expected * or a scope key like tenant_acme" },
  "--corr": { re: ID_RE, hint: "expected a correlation id" },
  "--pick": { re: /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, hint: "expected a JSON field path like items.0.id" },
  "--session": { re: /^[A-Za-z0-9._:@/-]{1,64}$/, hint: "expected 1..64 chars of [A-Za-z0-9._:@/-]" },
  "--slice": { re: /^[a-z][a-z0-9_]*$/, hint: "expected a cell id like escrow_order" },
  "--mime": { re: /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/, hint: "expected a mime type like application/pdf" },
  "--webhook": { re: /^[a-z][a-z0-9_]*$/, hint: "expected a resource id" },
  "--fixture": { re: ID_RE, hint: "expected a fixture name" },
  "--for": { re: ID_RE, hint: "expected a permit id" },
  "--approve": { re: ID_RE, hint: "expected a pending apply id" },
  "--reject": { re: ID_RE, hint: "expected a pending apply id" },
  "--from-corr": { re: ID_RE, hint: "expected a correlation id" },
  "--replay-dlq": { re: ID_RE, hint: "expected a signal id" },
};
const SPEC_VALUE_RULES: Readonly<Record<NonNullable<CliFlagSpec["valueRule"]>, RegExp>> = {
  idempotency_key: ID_RE,
  mirror_uri: /^(?:none|s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\s?#]*)?)$/,
};
const INT_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  "--limit": [1, 200],
  "--budget": [1, 500],
  "--turn-budget": [1, 1_000_000],
  "--expected-epoch": [0, Number.MAX_SAFE_INTEGER],
};

function validateTokenValue(name: string, val: string): string {
  if (name === "--have" && !/^[^:\s]+:(0|[1-9][0-9]*)$/.test(val))
    throw contractError(`invalid --have ${JSON.stringify(val)}; expected <attestation>:<cas>`);
  if (name === "--after" && !/^-?[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(val))
    throw contractError(`invalid --after cursor ${JSON.stringify(val)}; expected the next_cursor value from a prior page`);
  if (name !== "--have" && name !== "--after" && !/^[A-Za-z0-9][A-Za-z0-9._:@/,-]*~?[A-Za-z0-9._:@/,-]*$/.test(val))
    throw contractError(`invalid ${name} token ${JSON.stringify(val)}; pass the token verbatim from a prior frame`);
  return val;
}

function assertEnumAndRange(spec: CliFlagSpec, val: string, usage: string): void {
  const name = spec.cliFlag;
  if (spec.enumValues !== undefined && !spec.enumValues.includes(val))
    throw contractError(`invalid ${name} value ${JSON.stringify(val)}; valid values: ${spec.enumValues.join("|")}`, usage);
  const range = INT_RANGES[name];
  if (range !== undefined && (!/^-?\d+$/.test(val) || Number(val) < range[0] || Number(val) > range[1]))
    throw contractError(`${name} must be an integer ${range[0]}..${range[1]}`, usage);
}

function assertScalarShape(verb: CapcliVerb, spec: CliFlagSpec, val: string): void {
  const name = spec.cliFlag;
  const usage = `capcli ${verb} --help`;
  if (val.length === 0) throw contractError(`flag ${name} requires a non-empty value`, usage);
  assertEnumAndRange(spec, val, usage);
  const rule = VALUE_RULES[name];
  if (rule !== undefined && !rule.re.test(val)) throw contractError(`invalid ${name} value ${JSON.stringify(val)}; ${rule.hint}`, usage);
  if (spec.valueRule !== undefined && !SPEC_VALUE_RULES[spec.valueRule].test(val))
    throw contractError(`invalid ${name} value ${JSON.stringify(val)}; ${spec.valueRuleHint ?? "invalid value"}`, usage);
  if (name === "--intent" && val.length > 120) throw contractError("--intent must be at most 120 chars", usage);
  if (name === "--within" && !/^[1-9]\d*(ms|s|m|h|d)$/.test(val))
    throw contractError(`invalid --within value ${JSON.stringify(val)}; expected <N>(ms|s|m|h|d) like 30m or 1h`, usage);
}

const TOKEN_FLAGS: readonly string[] = ["--since", "--have", "--if-state", "--after", "--repair"];

function validateScalarValue(verb: CapcliVerb, spec: CliFlagSpec, val: string): string {
  assertScalarShape(verb, spec, val);
  const normalizers: Readonly<Record<string, (value: string) => string>> = {
    "--rpc-addr": (value) => normalizeRpcAddrCore(value, verb === "init" ? "init" : "up"),
    "--webhook-addr": (value) => normalizeBindAddrCore("--webhook-addr", value),
    "--mcp-addr": (value) => normalizeBindAddrCore("--mcp-addr", value),
  };
  const normalize = normalizers[spec.cliFlag];
  if (normalize !== undefined) return normalize(val);
  return TOKEN_FLAGS.includes(spec.cliFlag) ? validateTokenValue(spec.cliFlag, val) : val;
}

function validateListValue(verb: CapcliVerb, spec: CliFlagSpec, val: string): string {
  const items = val.split(",").map((item) => item.trim());
  if (val.length === 0 || items.some((item) => item.length === 0))
    throw contractError(`flag ${spec.cliFlag} requires a non-empty comma-separated list without empty items`, `capcli ${verb} --help`);
  if (new Set(items).size !== items.length) throw contractError(`flag ${spec.cliFlag} has duplicate items`, `capcli ${verb} --help`);
  if (spec.cliFlag === "--fields") {
    for (const item of items) {
      if (!/^[a-z_][a-z0-9_]*$/.test(item)) throw contractError(`invalid --fields item ${JSON.stringify(item)}; expected column names`);
    }
  }
  return items.join(",");
}

export function validateFlagValueCore(verb: CapcliVerb, spec: CliFlagSpec, val: string): string {
  if (spec.kind === "boolean") {
    if (val !== "true" && val !== "false")
      throw contractError(`invalid ${spec.cliFlag} value ${JSON.stringify(val)}; valid values: true|false`, `capcli ${verb} --help`);
    return val;
  }
  if (spec.kind === "string_list") return validateListValue(verb, spec, val);
  return validateScalarValue(verb, spec, val);
}

const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

const beforeDashDash = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

export function scanOutputFormatCore(argv: readonly string[]): OutputFormat | undefined {
  let format: OutputFormat | undefined;
  const scanned = beforeDashDash(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    let raw: string | undefined;
    if (token === "--format") raw = scanned[idx + 1];
    else if (token.startsWith("--format=")) raw = token.slice("--format=".length);
    if (raw !== undefined) format = isOutputFormat(raw) ? raw : undefined;
  }
  return format;
}

export const wantsVersionCore = (argv: readonly string[]): boolean =>
  beforeDashDash(argv).some((token) => token === "--version" || token === "-V");

export function rejectBannedFlagsCore(argv: readonly string[]): void {
  const hit = beforeDashDash(argv).find((t) => BANNED_FLAGS.includes(flagNameOf(t)));
  if (hit !== undefined)
    throw createCapcliError("E_BANNED_FLAG", `banned flag ${flagNameOf(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`);
}

export function parseMcpHttpAddrCore(rawAddr: string): McpHttpOptions {
  const normalized = normalizeBindAddrCore("--mcp-addr", rawAddr);
  const parsed = parseBindAddrCore(normalized);
  return { hostname: parsed.hostname, port: parsed.port, ...(parsed.path !== "/" ? { path: parsed.path } : {}) };
}
