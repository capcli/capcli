import { type CapcliDomainError, contractError, createCapcliError } from "./diagnostics.core.js";
import { JOURNAL_OUTCOMES, OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./enums.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { FROZEN_LIMITS, MAX_BUDGET_TOKENS, MAX_LIMIT_ROWS, MAX_TURN_BUDGET } from "./limits.core.js";
import { isArrayOf, isJcsObject, objectEntries, objectValues, pickOneOf } from "./object.core.js";
import type {
  CapcliLifecycleVerb,
  CapcliVerb,
  CliCommandSpec,
  CliFlagSpec,
  CliFlagValueRule,
  DataSubcommand,
  PermitSubcommand,
} from "./protocol.types.js";
import { suggestionSuffix } from "./suggest.core.js";
import type { OutputFormat } from "./system.types.js";
import { RPC_ADDR_HINT, normalizeRpcAddrCore } from "./url.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

/**
 * Pure declarative command contract shared by CLI, MCP, and RPC transport:
 * verbs, flag specs, flag-value validation, sync-arg and transport-arg
 * validation, and transport command schemas. Argv/shell parsing lives in
 * `@capcli/client`; nothing here reads argv or renders help.
 */

export const BANNED_FLAGS: readonly string[] = Object.freeze(["--force", "--override-budget", "--force-prod", "--verbose"]);
export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = Object.freeze(["init", "up", "down"]);

export const PERMIT_SUBCOMMANDS: readonly PermitSubcommand[] = Object.freeze([
  "list",
  "inspect",
  "grant",
  "revoke",
  "secret-set",
  "secret-reload",
  "approve",
]);

export const DATA_SUBCOMMANDS: readonly DataSubcommand[] = Object.freeze([
  "backup",
  "restore",
  "blob-put",
  "blob-get",
  "repair",
  "reconcile-io",
]);

const c = (
  verb: CapcliVerb,
  kind: CliCommandSpec["kind"],
  description: string,
  positionalKeys: readonly string[],
  requiredWireKeys: readonly string[] = [],
): CliCommandSpec =>
  Object.freeze({
    verb,
    kind,
    description,
    positionalKeys: Object.freeze(positionalKeys),
    requiredWireKeys: Object.freeze(requiredWireKeys),
  });

export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = Object.freeze([
  c("init", "lifecycle", "initialize workspace or scaffold", ["target", "arg", "name"]),
  c("up", "lifecycle", "start daemon runtime", []),
  c("down", "lifecycle", "stop daemon runtime", []),
  c("mcp", "mcp", "serve MCP transport", []),
  c("query", "query", "query a registered view", ["view", "params"], ["view"]),
  c("inspect", "query", "inspect a target or diagnostic view", ["target", "arg"], ["target"]),
  c("emit", "mutate", "emit a signal to a target", ["target", "payload"]),
  c("status", "query", "read principal status", []),
  c("verify", "query", "verify worktree bundle", ["target", "arg"]),
  c("apply", "mutate", "apply a staged bundle", ["target", "arg"]),
  c("permit", "mutate", "permit subcommand", ["sub", "arg"], ["sub"]),
  c("data", "mutate", "data subcommand", ["sub", "arg"], ["sub"]),
]);

type FlagExtra = Omit<CliFlagSpec, "cliFlag" | "wireKey" | "kind" | "verbs" | "description">;

const f = (input: {
  readonly cliFlag: string;
  readonly wireKey: string;
  readonly kind: CliFlagSpec["kind"];
  readonly verbs: CliFlagSpec["verbs"];
  readonly description: string;
  readonly extra?: FlagExtra | undefined;
}): CliFlagSpec => {
  const { cliFlag, wireKey, kind, verbs, description, extra } = input;
  return Object.freeze({
    cliFlag,
    wireKey,
    kind,
    verbs: verbs === "universal" ? verbs : Object.freeze(verbs),
    description,
    ...extra,
    ...(extra?.enumValues !== undefined ? { enumValues: Object.freeze(extra.enumValues) } : {}),
    ...(extra?.universalVerbs !== undefined ? { universalVerbs: Object.freeze(extra.universalVerbs) } : {}),
  });
};

const NO_MCP = ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;
const REMOTE_RPC_VERBS = ["down", "mcp", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;

const TRANSPORT_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f({
    cliFlag: "--format",
    wireKey: "format",
    kind: "string",
    verbs: "universal",
    description: "output format",
    extra: {
      enumValues: OUTPUT_FORMATS,
      globalValue: true,
    },
  }),
  f({
    cliFlag: "--since",
    wireKey: "since",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync since cursor",
    extra: { valueRule: "sync_token" },
  }),
  f({
    cliFlag: "--have",
    wireKey: "have",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync have cursor",
    extra: { valueRule: "sync_have" },
  }),
  f({
    cliFlag: "--repair",
    wireKey: "repair",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync repair subtree prefix token",
    extra: {
      valueHint: "<prefix>",
      valueRule: "sync_token",
    },
  }),
  f({
    cliFlag: "--fields",
    wireKey: "fields",
    kind: "string_list",
    verbs: ["status", "inspect", "query"],
    description: "selected fields",
    extra: { valueRule: "fields_list" },
  }),
  f({
    cliFlag: "--budget",
    wireKey: "budget",
    kind: "number",
    verbs: ["status", "inspect", "query"],
    description: "sync budget",
    extra: {
      integer: true,
      min: 1,
      max: MAX_BUDGET_TOKENS,
    },
  }),
  f({
    cliFlag: "--after",
    wireKey: "after",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "pagination after cursor",
    extra: { valueRule: "after_cursor" },
  }),
  f({
    cliFlag: "--if-state",
    wireKey: "if_state",
    kind: "string",
    verbs: ["emit"],
    description: "conditional state guard",
    extra: { valueRule: "sync_token" },
  }),
]);

export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(
  TRANSPORT_FLAG_SPECS.filter((spec) => spec.cliFlag !== "--format" && spec.cliFlag !== "--if-state").map((spec) => spec.cliFlag),
);

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f({ cliFlag: "--permit", wireKey: "permit", kind: "string", verbs: "universal", description: "permit token" }),
  f({
    cliFlag: "--scope-key",
    wireKey: "scope_key",
    kind: "string",
    verbs: "universal",
    description: "tenant scope key",
    extra: {
      headerKey: TRANSPORT_HEADERS.SCOPE,
      universalVerbs: ["init", "query", "inspect", "emit", "status", "permit", "data"],
      valueRule: "scope_key",
    },
  }),
  f({
    cliFlag: "--intent",
    wireKey: "intent",
    kind: "string",
    verbs: "universal",
    description: "audit intent",
    extra: {
      headerKey: TRANSPORT_HEADERS.INTENT,
      universalVerbs: ["emit", "apply"],
      max: FROZEN_LIMITS.MAX_INTENT_CHARS,
    },
  }),
  f({
    cliFlag: "--corr",
    wireKey: "corr",
    kind: "string",
    verbs: "universal",
    description: "correlation id",
    extra: {
      headerKey: TRANSPORT_HEADERS.CORR,
      universalVerbs: ["emit"],
      valueRule: "corr_id",
    },
  }),
  f({
    cliFlag: "--pick",
    wireKey: "pick",
    kind: "string",
    verbs: "universal",
    description: "json field path",
    extra: {
      headerKey: TRANSPORT_HEADERS.PICK,
      universalVerbs: NO_MCP,
      valueRule: "pick_path",
    },
  }),
  f({
    cliFlag: "--out",
    wireKey: "out",
    kind: "string",
    verbs: "universal",
    description: "output file",
    extra: { headerKey: TRANSPORT_HEADERS.OUT, universalVerbs: NO_MCP },
  }),
  f({
    cliFlag: "--dry-run",
    wireKey: "dry_run",
    kind: "boolean",
    verbs: "universal",
    description: "dry run",
    extra: {
      headerKey: TRANSPORT_HEADERS.DRY_RUN,
      universalVerbs: ["init", "emit", "apply", "permit", "data"],
    },
  }),
  f({
    cliFlag: "--confirm",
    wireKey: "confirm",
    kind: "boolean",
    verbs: "universal",
    description: "confirm mutation",
    extra: {
      headerKey: TRANSPORT_HEADERS.CONFIRM,
      universalVerbs: ["emit", "permit", "data"],
    },
  }),
  f({
    cliFlag: "--env",
    wireKey: "env",
    kind: "string",
    verbs: "universal",
    description: "runtime environment",
    extra: {
      headerKey: TRANSPORT_HEADERS.ENV,
      enumValues: ["dev", "sim", "prod"],
    },
  }),
  f({
    cliFlag: "--quiet",
    wireKey: "quiet",
    kind: "boolean",
    verbs: "universal",
    description: "suppress output",
    extra: { headerKey: TRANSPORT_HEADERS.QUIET },
  }),
  f({
    cliFlag: "--no-color",
    wireKey: "no_color",
    kind: "boolean",
    verbs: "universal",
    description: "disable ANSI color",
    extra: {
      headerKey: TRANSPORT_HEADERS.NO_COLOR,
    },
  }),
  f({ cliFlag: "--help", wireKey: "help", kind: "boolean", verbs: "universal", description: "show help" }),
  f({
    cliFlag: "--slice",
    wireKey: "slice",
    kind: "string",
    verbs: ["init", "status", "verify"],
    description: "cell slice",
    extra: {
      valueRule: "cell_id",
    },
  }),
  f({ cliFlag: "--seed", wireKey: "seed", kind: "boolean", verbs: ["init"], description: "seed starter workspace" }),
  f({
    cliFlag: "--mirror",
    wireKey: "mirror",
    kind: "string",
    verbs: ["init", "up", "down"],
    description: "s3 mirror uri",
    extra: {
      valueRule: "mirror_uri",
    },
  }),
  f({ cliFlag: "--refresh-surface", wireKey: "refresh_surface", kind: "boolean", verbs: ["init"], description: "refresh surface files" }),
  f({
    cliFlag: "--from-corr",
    wireKey: "from_corr",
    kind: "string",
    verbs: ["init"],
    description: "scaffold from correlation id",
    extra: {
      valueRule: "id_token",
      valueRuleHint: "expected a correlation id",
    },
  }),
  f({ cliFlag: "--to-cell", wireKey: "to_cell", kind: "boolean", verbs: ["init"], description: "scaffold cell" }),
  f({ cliFlag: "--to-scenario", wireKey: "to_scenario", kind: "boolean", verbs: ["init"], description: "scaffold scenario" }),
  f({ cliFlag: "--to-fixture", wireKey: "to_fixture", kind: "boolean", verbs: ["init"], description: "scaffold fixture" }),
  f({ cliFlag: "--to-mock", wireKey: "to_mock", kind: "boolean", verbs: ["init"], description: "scaffold mock" }),
  f({ cliFlag: "--openapi", wireKey: "openapi", kind: "string", verbs: ["init"], description: "openapi spec source" }),
  f({ cliFlag: "--ops", wireKey: "ops", kind: "string_list", verbs: ["init"], description: "selected openapi ops" }),
  f({ cliFlag: "--fetch", wireKey: "fetch", kind: "boolean", verbs: ["init"], description: "fetch remote openapi" }),
  f({ cliFlag: "--attention", wireKey: "attention", kind: "boolean", verbs: ["status"], description: "triage inbox" }),
  f({ cliFlag: "--caps", wireKey: "caps", kind: "boolean", verbs: ["status"], description: "capabilities" }),
  f({ cliFlag: "--drift", wireKey: "drift", kind: "boolean", verbs: ["status"], description: "bundle drift" }),
  f({ cliFlag: "--receipt", wireKey: "receipt", kind: "boolean", verbs: ["status"], description: "last receipt" }),
  f({ cliFlag: "--watch", wireKey: "watch", kind: "boolean", verbs: ["status"], description: "live refresh" }),
  f({ cliFlag: "--fast", wireKey: "fast", kind: "boolean", verbs: ["verify"], description: "fast check" }),
  f({ cliFlag: "--contracts-only", wireKey: "contracts_only", kind: "boolean", verbs: ["verify"], description: "contracts only" }),
  f({ cliFlag: "--infer-rights", wireKey: "infer_rights", kind: "boolean", verbs: ["verify"], description: "infer rights" }),
  f({ cliFlag: "--no-surface", wireKey: "no_surface", kind: "boolean", verbs: ["verify"], description: "skip surface" }),
  f({ cliFlag: "--bundle-out", wireKey: "bundle_out", kind: "string", verbs: ["verify"], description: "export dir" }),
  f({ cliFlag: "--stage", wireKey: "stage", kind: "boolean", verbs: ["apply"], description: "stage dry-run" }),
  f({
    cliFlag: "--approve",
    wireKey: "approve",
    kind: "string",
    verbs: ["apply"],
    description: "approval id",
    extra: { valueRule: "id_token", valueRuleHint: "expected a pending apply id" },
  }),
  f({
    cliFlag: "--reject",
    wireKey: "reject",
    kind: "string",
    verbs: ["apply"],
    description: "reject id",
    extra: { valueRule: "id_token", valueRuleHint: "expected a pending apply id" },
  }),
  f({
    cliFlag: "--session",
    wireKey: "session",
    kind: "string",
    verbs: ["status", "inspect", "emit"],
    description: "session audit label",
    extra: {
      headerKey: TRANSPORT_HEADERS.SESSION,
      valueRule: "session_label",
      max: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    },
  }),
  f({
    cliFlag: "--for",
    wireKey: "for",
    kind: "string",
    verbs: ["inspect"],
    description: "target permit for coverage",
    extra: {
      valueRule: "id_token",
      valueRuleHint: "expected a permit id",
    },
  }),
  f({ cliFlag: "--turns", wireKey: "turns", kind: "boolean", verbs: ["inspect"], description: "list journal turns" }),
  f({
    cliFlag: "--within",
    wireKey: "within",
    kind: "string",
    verbs: ["inspect"],
    description: "journal lookback duration",
    extra: {
      valueRule: "within_duration",
    },
  }),
  f({
    cliFlag: "--outcome",
    wireKey: "outcome",
    kind: "string",
    verbs: ["inspect"],
    description: "filter turns by outcome",
    extra: { enumValues: JOURNAL_OUTCOMES },
  }),
  f({
    cliFlag: "--limit",
    wireKey: "limit",
    kind: "number",
    verbs: ["inspect"],
    description: "max rows returned",
    extra: { integer: true, min: 1, max: MAX_LIMIT_ROWS },
  }),
  f({ cliFlag: "--target", wireKey: "target", kind: "string", verbs: ["emit"], description: "explicit target" }),
  f({
    cliFlag: "--expected-epoch",
    wireKey: "expected_epoch",
    kind: "number",
    verbs: ["emit"],
    description: "epoch guard",
    extra: {
      integer: true,
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    },
  }),
  f({
    cliFlag: "--dedup-key",
    wireKey: "dedup_key",
    kind: "string",
    verbs: ["emit"],
    description: "idempotency key",
    extra: {
      valueRule: "idempotency_key",
    },
  }),
  f({ cliFlag: "--wait", wireKey: "wait", kind: "boolean", verbs: ["emit", "permit"], description: "wait for settle" }),
  f({
    cliFlag: "--replay-dlq",
    wireKey: "replay_dlq",
    kind: "string",
    verbs: ["emit"],
    description: "dlq signal id",
    extra: { valueRule: "id_token", valueRuleHint: "expected a signal id" },
  }),
  f({
    cliFlag: "--fixture",
    wireKey: "fixture",
    kind: "string",
    verbs: ["emit"],
    description: "cell fixture name",
    extra: { valueRule: "id_token", valueRuleHint: "expected a fixture name" },
  }),
  f({ cliFlag: "--state", wireKey: "state", kind: "string", verbs: ["emit"], description: "dry-run pre-state json or @file" }),
  f({
    cliFlag: "--principal",
    wireKey: "principal",
    kind: "string",
    verbs: ["permit"],
    description: "principal class",
    extra: { enumValues: ["human", "agent", "service"] },
  }),
  f({
    cliFlag: "--taint",
    wireKey: "taint",
    kind: "string",
    verbs: ["permit"],
    description: "taint class",
    extra: { enumValues: ["clean", "untrusted"] },
  }),
  f({ cliFlag: "--rights", wireKey: "rights", kind: "string_list", verbs: ["permit"], description: "comma-separated rights" }),
  f({
    cliFlag: "--turn-budget",
    wireKey: "turn_budget",
    kind: "number",
    verbs: ["permit"],
    description: "turn budget",
    extra: { integer: true, min: 1, max: MAX_TURN_BUDGET },
  }),
  f({
    cliFlag: "--webhook",
    wireKey: "webhook",
    kind: "string",
    verbs: ["permit"],
    description: "webhook resource",
    extra: { valueRule: "cell_id", valueRuleHint: "expected a resource id" },
  }),
  f({ cliFlag: "--note", wireKey: "note", kind: "string", verbs: ["permit"], description: "approval note" }),
  f({
    cliFlag: "--mime",
    wireKey: "mime",
    kind: "string",
    verbs: ["data"],
    description: "blob mime",
    extra: {
      valueRule: "mime_type",
    },
  }),
  f({ cliFlag: "--drop-poison", wireKey: "drop_poison", kind: "boolean", verbs: ["data"], description: "drop poisoned signal" }),
  f({
    cliFlag: "--resolution",
    wireKey: "resolution",
    kind: "string",
    verbs: ["data"],
    description: "reconcile resolution",
    extra: { enumValues: ["ok", "fail"] },
  }),
  f({ cliFlag: "--payload", wireKey: "payload", kind: "string", verbs: ["data"], description: "reconcile payload" }),
  f({ cliFlag: "--recovery", wireKey: "recovery", kind: "boolean", verbs: ["up"], description: "recovery readonly mode" }),
  f({ cliFlag: "--webhook-addr", wireKey: "webhook_addr", kind: "string", verbs: ["up"], description: "webhook bind address" }),
  f({
    cliFlag: "--rpc-addr",
    wireKey: "rpc_addr",
    kind: "string",
    verbs: ["init", "up"],
    description: "rpc bind address",
    extra: { valueRule: "rpc_addr" },
  }),
  f({
    cliFlag: "--rpc-addr",
    wireKey: "rpc_addr",
    kind: "string",
    verbs: REMOTE_RPC_VERBS,
    description: "daemon rpc endpoint",
    extra: { cliOnly: true, valueRule: "rpc_addr" },
  }),
  f({
    cliFlag: "--rpc-tls-cert",
    wireKey: "rpc_tls_cert",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS certificate file or PEM",
    extra: { cliOnly: true },
  }),
  f({
    cliFlag: "--rpc-tls-key",
    wireKey: "rpc_tls_key",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS private key file or PEM",
    extra: { cliOnly: true },
  }),
  f({
    cliFlag: "--rpc-tls-ca",
    wireKey: "rpc_tls_ca",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS client CA file or PEM for mTLS",
    extra: { cliOnly: true },
  }),
  f({
    cliFlag: "--rpc-allow-plaintext-nonloopback",
    wireKey: "rpc_allow_plaintext_nonloopback",
    kind: "boolean",
    verbs: ["up"],
    description: "allow plaintext non-loopback rpc/webhook bind",
    extra: {
      cliOnly: true,
    },
  }),
  f({ cliFlag: "--mcp-addr", wireKey: "mcp_addr", kind: "string", verbs: ["mcp"], description: "mcp streamable http bind address" }),
  ...TRANSPORT_FLAG_SPECS,
  f({
    cliFlag: "--state-dir",
    wireKey: "state_dir",
    kind: "string",
    verbs: "universal",
    description: "state directory",
    extra: {
      valueHint: "<path>",
      cliOnly: true,
      globalValue: true,
    },
  }),
]);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

interface ValueRuleDef {
  readonly re?: RegExp;
  readonly test?: (raw: string) => boolean;
  readonly hint: string;
  readonly message?: ((flag: string, raw: string) => string) | undefined;
}

const VALUE_RULES: Readonly<Record<CliFlagValueRule, ValueRuleDef>> = Object.freeze({
  scope_key: { re: /^(\*|[A-Za-z0-9][A-Za-z0-9._-]*)$/, hint: "expected * or a scope key like tenant_acme" },
  corr_id: { re: ID_RE, hint: "expected a correlation id" },
  pick_path: { re: /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, hint: "expected a JSON field path like items.0.id" },
  session_label: { re: /^[A-Za-z0-9._:@/-]{1,64}$/, hint: "expected 1..64 chars of [A-Za-z0-9._:@/-]" },
  cell_id: { re: /^[a-z][a-z0-9_]*$/, hint: "expected a cell id like escrow_order" },
  mime_type: { re: /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/, hint: "expected a mime type like application/pdf" },
  within_duration: { re: /^[1-9]\d*(ms|s|m|h|d)$/, hint: "expected <N>(ms|s|m|h|d) like 30m or 1h" },
  mirror_uri: {
    re: /^(?:none|s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\s?#]*)?)$/,
    hint: "expected s3://<bucket>[/<prefix>] or none",
  },
  rpc_addr: {
    test: (raw) => {
      try {
        normalizeRpcAddrCore(raw, { allowHttps: true });
        return true;
      } catch {
        return false;
      }
    },
    hint: RPC_ADDR_HINT,
  },
  idempotency_key: { re: ID_RE, hint: "expected an idempotency key" },
  id_token: { re: ID_RE, hint: "expected an id" },
  sync_token: {
    re: /^[A-Za-z0-9][A-Za-z0-9._:@/,-]*~?[A-Za-z0-9._:@/,-]*$/,
    hint: "pass the token verbatim from a prior frame",
    message: (flag, raw) => `invalid ${flag} token ${JSON.stringify(raw)}; pass the token verbatim from a prior frame`,
  },
  sync_have: {
    re: /^[^:\s]+:(0|[1-9][0-9]*)$/,
    hint: "expected <attestation>:<cas>",
    message: (_flag, raw) => `invalid --have ${JSON.stringify(raw)}; expected <attestation>:<cas>`,
  },
  after_cursor: {
    re: /^-?[A-Za-z0-9][A-Za-z0-9._:@/-]*$/,
    hint: "expected the next_cursor value from a prior page",
    message: (_flag, raw) => `invalid --after cursor ${JSON.stringify(raw)}; expected the next_cursor value from a prior page`,
  },
  fields_list: { re: /^[a-z_][a-z0-9_]*$/, hint: "expected column names" },
});

const usageFor = (verb: CapcliVerb | undefined): string | undefined => (verb === undefined ? undefined : `capcli ${verb} --help`);

function assertValueRule(spec: CliFlagSpec, raw: string, verb: CapcliVerb | undefined): void {
  if (spec.valueRule === undefined) return;
  const rule = VALUE_RULES[spec.valueRule];
  if (rule.test !== undefined ? rule.test(raw) : rule.re?.test(raw) === true) return;
  const message =
    rule.message !== undefined
      ? rule.message(spec.cliFlag, raw)
      : `invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; ${spec.valueRuleHint ?? rule.hint}`;
  throw contractError(message, usageFor(verb));
}

function validateBoolean(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (!strict && (raw === "true" || raw === "false")) return raw === "true";
  throw contractError(`invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; valid values: true|false`, usageFor(verb));
}

function parseIntegerRaw(raw: JcsValue, strict: boolean): number {
  if (typeof raw === "number") return raw;
  if (!strict && typeof raw === "string" && /^-?\d+$/.test(raw)) return Number(raw);
  return Number.NaN;
}

function parseDecimalRaw(raw: JcsValue, strict: boolean): number {
  if (typeof raw === "number") return raw;
  if (!strict && typeof raw === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return Number.NaN;
}

function validateRangedNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  const parsed = parseIntegerRaw(raw, strict);
  const min = spec.min ?? 0;
  const max = spec.max ?? 0;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw contractError(`${spec.cliFlag} must be an integer ${min}..${max}`, usageFor(verb));
  return parsed;
}

function validateUnrangedNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  const parsed = parseDecimalRaw(raw, strict);
  if (!Number.isFinite(parsed) || Object.is(parsed, -0))
    throw contractError(`flag ${spec.cliFlag} requires a finite JCS number`, usageFor(verb));
  if (spec.integer === true && !Number.isSafeInteger(parsed))
    throw contractError(`flag ${spec.cliFlag} requires a safe integer`, usageFor(verb));
  if (spec.min !== undefined && parsed < spec.min) throw contractError(`flag ${spec.cliFlag} must be >= ${spec.min}`, usageFor(verb));
  if (spec.max !== undefined && parsed > spec.max) throw contractError(`flag ${spec.cliFlag} must be <= ${spec.max}`, usageFor(verb));
  return parsed;
}

function validateNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  if (typeof raw === "string" && raw.length === 0) throw contractError(`flag ${spec.cliFlag} requires a non-empty value`, usageFor(verb));
  return spec.min !== undefined && spec.max !== undefined
    ? validateRangedNumber(spec, raw, verb, strict)
    : validateUnrangedNumber(spec, raw, verb, strict);
}

function listItems(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  if (typeof raw === "string" && !strict) return raw.split(",").map((item) => item.trim());
  if (!isArrayOf(raw)) throw contractError(`flag ${spec.cliFlag} requires string[]`, usageFor(verb));
  return raw.map((item) => {
    if (typeof item !== "string") throw contractError(`flag ${spec.cliFlag} requires string[]`, usageFor(verb));
    return strict ? item : item.trim();
  });
}

function validateList(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  const items = listItems(spec, raw, verb, strict);
  if (items.length === 0 || items.some((item) => item.length === 0))
    throw contractError(`flag ${spec.cliFlag} requires a non-empty comma-separated list without empty items`, usageFor(verb));
  if (new Set(items).size !== items.length) throw contractError(`flag ${spec.cliFlag} has duplicate items`, usageFor(verb));
  if (spec.valueRule === "fields_list") {
    for (const item of items) {
      if (VALUE_RULES.fields_list.re?.test(item) !== true)
        throw createCapcliError({
          code: "E_CONTRACT_VIOLATION",
          remedy: `invalid --fields item ${JSON.stringify(item)}; expected column names`,
          culprit: "caller",
        });
    }
  }
  return Object.freeze(items);
}

function validateString(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined): string {
  if (typeof raw !== "string") throw contractError(`flag ${spec.cliFlag} requires string`, usageFor(verb));
  if (raw.length === 0) throw contractError(`flag ${spec.cliFlag} requires a non-empty value`, usageFor(verb));
  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw))
    throw contractError(`invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; valid values: ${spec.enumValues.join("|")}`, usageFor(verb));
  assertValueRule(spec, raw, verb);
  if (spec.max !== undefined && raw.length > spec.max)
    throw contractError(`${spec.cliFlag} must be at most ${spec.max} chars`, usageFor(verb));
  return raw;
}

export function validateCliFlagValueCore(
  spec: CliFlagSpec,
  raw: JcsValue,
  verb?: CapcliVerb,
  opts?: { readonly strict?: boolean | undefined },
): JcsValue {
  const strict = opts?.strict === true;
  if (raw === null) throw contractError(`flag ${spec.cliFlag} must not be null; omit it instead`, usageFor(verb));
  if (spec.kind === "boolean") return validateBoolean(spec, raw, verb, strict);
  if (spec.kind === "number") return validateNumber(spec, raw, verb, strict);
  if (spec.kind === "string_list") return validateList(spec, raw, verb, strict);
  return validateString(spec, raw, verb);
}

export const isOutputFormat = (value: JcsValue | undefined): value is OutputFormat =>
  typeof value === "string" && pickOneOf(OUTPUT_FORMATS, value) !== undefined;

export const resolveCommandSpec = (verb: string | undefined): CliCommandSpec | undefined =>
  CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);

export const specAppliesToVerb = (spec: CliFlagSpec, verb: CapcliVerb): boolean =>
  spec.verbs === "universal" ? spec.universalVerbs === undefined || spec.universalVerbs.includes(verb) : spec.verbs.includes(verb);

export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.cliFlag === flagName && specAppliesToVerb(spec, verb));

export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === flag && candidate.verbs === "universal");
  return spec === undefined || specAppliesToVerb(spec, verb);
};

export const acceptedFlagsForVerb = (verb: CapcliVerb): readonly string[] =>
  CLI_FLAG_SPECS.filter((spec) => specAppliesToVerb(spec, verb)).map((spec) => spec.cliFlag);

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : validateCliFlagValueCore(spec, raw);

const hasWireKeyCore = (wire: JcsObject, key: string): boolean => wire[key] !== undefined && wire[key] !== false;
const flagNameForWireKeyCore = (key: string): string => `--${key.replaceAll("_", "-")}`;
const usageErrorCore = (message: string, usage: string): CapcliDomainError =>
  createCapcliError({ code: "E_NEEDS_INPUT", remedy: `${message}; usage: ${usage}`, culprit: "caller", nextCommand: usage });

function assertNoExtraPositionalCore(verb: CapcliVerb, positional: readonly string[], max: number, usage: string): void {
  if (positional.length > max)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[max])} for ${verb}; usage: ${usage}`, usage);
}

function rejectFlagsForContextCore(context: string, wire: JcsObject, keys: readonly string[], usage: string): void {
  for (const key of keys) {
    if (hasWireKeyCore(wire, key))
      throw contractError(`flag ${flagNameForWireKeyCore(key)} is invalid for ${context}; usage: ${usage}`, usage);
  }
}

function requireArgCore(context: string, arg: string | undefined, label: string, usage: string, lenient: boolean): void {
  if (!lenient && (arg === undefined || arg.length === 0)) throw usageErrorCore(`missing ${label} for ${context}`, usage);
}

export function assertCombos(combos: readonly (readonly [boolean, string, (string | undefined)?])[], usage?: string): void {
  for (const [bad, message, comboUsage] of combos) {
    if (bad) throw contractError(message, comboUsage ?? usage);
  }
}

const looksLikePayload = (value: string): boolean => value.startsWith("{") || value.startsWith("@") || value === "-";

export function resolveEmitPositionals(positional: readonly string[], wire: JcsObject): readonly string[] {
  const targetFlag = typeof wire["target"] === "string" ? wire["target"] : undefined;
  if (targetFlag === undefined) return positional;
  const first = positional[0];
  if (first === undefined || looksLikePayload(first)) return positional;
  throw contractError(
    `conflicting emit target: positional ${JSON.stringify(first)} and --target ${JSON.stringify(targetFlag)}; supply only one`,
    "capcli emit <target> [payload-json]",
  );
}

const wireStr = (wire: JcsObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;

export function validateUpTls(wire: JcsObject): void {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const rpcAddr = wireStr(wire, "rpc_addr");
  assertCombos(
    [
      [(cert === undefined) !== (key === undefined), "--rpc-tls-cert and --rpc-tls-key must be supplied together"],
      [ca !== undefined && cert === undefined, "--rpc-tls-ca requires --rpc-tls-cert and --rpc-tls-key"],
      [
        rpcAddr?.startsWith("https://") === true && cert === undefined,
        "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      ],
      [
        cert !== undefined && (rpcAddr === undefined || !/^https?:\/\//.test(rpcAddr)),
        "--rpc-tls-cert/--rpc-tls-key require --rpc-addr http://host:port or https://host:port",
      ],
    ],
    "capcli up --help",
  );
}

export function assertSubcommandFlagRules(sub: string, rules: readonly (readonly [readonly string[], boolean, string])[]): void {
  for (const [allowed, present, message] of rules) {
    if (present && !allowed.includes(sub)) throw contractError(message);
  }
}
const headerSpecFor = (key: string): CliFlagSpec | undefined => CLI_FLAG_SPECS.find((spec) => spec.headerKey === key);

function validatedHeaderValue(
  verb: CapcliVerb,
  key: string,
  raw: JcsValue,
  argsWire: Record<string, JcsValue>,
): readonly [string, JcsValue] | undefined {
  if (raw === null) throw contractError(`header ${JSON.stringify(key)} must not be null; omit it instead`);
  if (typeof raw !== "string") throw contractError(`header ${JSON.stringify(key)} must be a string`);
  if (key === TRANSPORT_HEADERS.TTY || key === TRANSPORT_HEADERS.EXPLICIT_FORMAT) {
    if (raw !== "0" && raw !== "1") throw contractError(`header ${JSON.stringify(key)} must be "0" or "1"`);
    return undefined;
  }
  const spec = headerSpecFor(key);
  if (spec === undefined)
    throw contractError(`unknown header ${JSON.stringify(key)}${suggestionSuffix(key, objectValues(TRANSPORT_HEADERS))}`);
  if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cliFlag} is invalid for ${verb}`);
  const value = validateCliFlagValueCore(spec, raw, verb);
  const argValue = argsWire[spec.wireKey];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractError(`conflicting ${spec.cliFlag} argument and ${key} header; supply only one value`);
  return [spec.wireKey, value];
}

function validatedHeadersCore(
  verb: CapcliVerb,
  headers: JcsObject | undefined,
  argsWire: Record<string, JcsValue>,
): Record<string, JcsValue> {
  const rawHeaders: unknown = headers ?? {};
  if (!isJcsObject(rawHeaders)) throw contractError("headers must be an object");
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawHeaders)) {
    const entry = validatedHeaderValue(verb, key, raw, argsWire);
    if (entry !== undefined) wire[entry[0]] = entry[1];
  }
  return wire;
}

type ContextRule = readonly [readonly string[], readonly string[]];

interface SubcommandConfig {
  readonly subs: readonly string[];
  readonly noArg: readonly string[];
  readonly optionalArg: readonly string[];
  readonly context: readonly ContextRule[];
}

const SUBCOMMANDS: Readonly<Record<"permit" | "data", SubcommandConfig>> = {
  permit: {
    subs: PERMIT_SUBCOMMANDS,
    noArg: ["list", "grant"],
    optionalArg: ["secret-reload"],
    context: [
      [["grant"], ["principal", "taint", "rights", "turn_budget", "webhook"]],
      [["approve"], ["note", "wait"]],
      [["grant", "revoke"], ["dry_run"]],
      [["revoke"], ["confirm"]],
    ],
  },
  data: {
    subs: DATA_SUBCOMMANDS,
    noArg: [],
    optionalArg: ["backup"],
    context: [
      [["blob-put"], ["mime"]],
      [["repair"], ["drop_poison"]],
      [["reconcile-io"], ["resolution", "payload"]],
      [["backup", "restore", "blob-put", "blob-get"], ["dry_run"]],
      [["restore", "repair", "reconcile-io"], ["confirm"]],
    ],
  },
};

function validateSubcommand(verb: "permit" | "data", positional: readonly string[], wire: JcsObject, lenient: boolean): string | undefined {
  const config = SUBCOMMANDS[verb];
  const usage = `capcli ${verb} <subcommand> [arg]`;
  const sub = positional[0];
  if (sub === undefined) {
    if (lenient) return undefined;
    throw usageErrorCore("missing <subcommand>", usage);
  }
  if (!config.subs.some((known) => known === sub))
    throw contractError(
      `unknown ${verb} subcommand ${JSON.stringify(sub)}${suggestionSuffix(sub, config.subs)}; valid subcommands: ${config.subs.join(", ")}`,
      usage,
    );
  assertNoExtraPositionalCore(verb, positional, 2, usage);
  if (config.noArg.includes(sub) && positional[1] !== undefined)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for ${verb} ${sub}`, usage);
  if (!config.noArg.includes(sub) && !config.optionalArg.includes(sub))
    requireArgCore(`${verb} ${sub}`, positional[1], "<arg>", `capcli ${verb} ${sub} <arg>`, lenient);
  for (const [allowed, keys] of config.context) {
    if (!allowed.includes(sub)) rejectFlagsForContextCore(`${verb} ${sub}`, wire, keys, usage);
  }
  return sub;
}

function validatePermitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("permit", positional, wire, lenient);
  if (sub === "revoke" && !hasWireKeyCore(wire, "confirm") && !hasWireKeyCore(wire, "dry_run") && !lenient)
    throw usageErrorCore("permit revoke requires --dry-run or --confirm", "capcli permit revoke <permit_id> --confirm");
  if (sub === "grant" && !hasWireKeyCore(wire, "rights") && !lenient)
    throw usageErrorCore(
      "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100)",
      "capcli permit grant --rights <a,b>",
    );
}

const hasAnyWireKey = (wire: JcsObject, keys: readonly string[]): boolean => keys.some((key) => hasWireKeyCore(wire, key));

function validateDataCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("data", positional, wire, lenient);
  if (lenient) return;
  if (sub === "blob-get" && !hasAnyWireKey(wire, ["out", "dry_run"]))
    throw usageErrorCore("missing --out <file> for data blob-get", "capcli data blob-get <sha256> --out <file>");
  if (sub === "restore" && !hasAnyWireKey(wire, ["confirm", "dry_run"]))
    throw usageErrorCore("data restore requires --dry-run or --confirm", "capcli data restore <snapshot-id|path> --confirm");
  if ((sub === "repair" || sub === "reconcile-io") && !hasWireKeyCore(wire, "confirm"))
    throw usageErrorCore(`data ${sub} requires --confirm`, `capcli data ${sub} <arg> --confirm`);
}

const INIT_MODE_KEYS: readonly string[] = [
  "seed",
  "mirror",
  "rpc_addr",
  "slice",
  "refresh_surface",
  "from_corr",
  "openapi",
  "ops",
  "fetch",
];
const INIT_HEADS: readonly string[] = ["scaffold", "resource", "worktree"];
const INIT_USAGE = "capcli init [scaffold|resource|worktree] [args]";

function validateInitTail(wire: JcsObject, toKindCount: number): void {
  if (hasWireKeyCore(wire, "refresh_surface")) {
    rejectFlagsForContextCore(
      "init --refresh-surface",
      wire,
      INIT_MODE_KEYS.filter((k) => k !== "refresh_surface"),
      INIT_USAGE,
    );
    if (toKindCount > 0) throw contractError("scaffold kind flags require init scaffold --from-corr", INIT_USAGE);
    return;
  }
  if (hasWireKeyCore(wire, "from_corr")) {
    rejectFlagsForContextCore(
      "init --from-corr",
      wire,
      ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
      INIT_USAGE,
    );
    return;
  }
  rejectFlagsForContextCore("init", wire, ["openapi", "ops", "fetch"], INIT_USAGE);
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitScaffold(positional: readonly string[], wire: JcsObject, toKindCount: number): void {
  assertNoExtraPositionalCore("init", positional, 3, INIT_USAGE);
  const kindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
  if (kindPos && positional[2] !== undefined && hasWireKeyCore(wire, "from_corr"))
    throw contractError("init scaffold --from-corr takes no kind/name positional", INIT_USAGE);
  if (!kindPos && positional[2] !== undefined)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[2])} for init scaffold`, INIT_USAGE);
  rejectFlagsForContextCore(
    "init scaffold",
    wire,
    ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
    INIT_USAGE,
  );
  if (toKindCount > 0 && !hasWireKeyCore(wire, "from_corr")) throw contractError("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitResource(positional: readonly string[], wire: JcsObject, toKindCount: number, lenient: boolean): void {
  assertNoExtraPositionalCore("init", positional, 2, INIT_USAGE);
  requireArgCore("init resource", positional[1], "<id>", "capcli init resource <id> --openapi <file|url>", lenient);
  if (!hasWireKeyCore(wire, "openapi") && !lenient)
    throw usageErrorCore("missing --openapi <file|url> for init resource", "capcli init resource <id> --openapi <file|url>");
  rejectFlagsForContextCore("init resource", wire, ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "from_corr"], INIT_USAGE);
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitWorktree(positional: readonly string[], wire: JcsObject, toKindCount: number): void {
  assertNoExtraPositionalCore("init", positional, positional[0] === "worktree" ? 1 : 0, INIT_USAGE);
  rejectFlagsForContextCore(
    "init worktree",
    wire,
    ["seed", "mirror", "rpc_addr", "refresh_surface", "from_corr", "openapi", "ops", "fetch"],
    INIT_USAGE,
  );
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const toKinds = ["to_cell", "to_scenario", "to_fixture", "to_mock"].filter((key) => hasWireKeyCore(wire, key));
  if (toKinds.length > 1)
    throw contractError(`supply only one scaffold kind flag, got ${toKinds.map(flagNameForWireKeyCore).join(", ")}`, INIT_USAGE);
  const head = positional[0];
  if (head !== undefined && !INIT_HEADS.includes(head))
    throw contractError(
      `unknown init target ${JSON.stringify(head)}${suggestionSuffix(head, INIT_HEADS)}; usage: ${INIT_USAGE}`,
      INIT_USAGE,
    );
  if (head === "scaffold") {
    validateInitScaffold(positional, wire, toKinds.length);
    return;
  }
  if (head === "resource") {
    validateInitResource(positional, wire, toKinds.length, lenient);
    return;
  }
  if (head === "worktree" || hasWireKeyCore(wire, "slice")) {
    validateInitWorktree(positional, wire, toKinds.length);
    return;
  }
  validateInitTail(wire, toKinds.length);
}

const SYNC_KEYS: readonly string[] = ["since", "have", "repair", "fields", "budget", "after"];

function validateStatus(wire: JcsObject): void {
  const usage = "capcli status [flags]";
  const projections = ["caps", "attention", "drift", "receipt", "watch"].filter((key) => hasWireKeyCore(wire, key));
  const syncKeys = SYNC_KEYS.filter((key) => hasWireKeyCore(wire, key));
  const syncAllowed = hasWireKeyCore(wire, "caps") || hasWireKeyCore(wire, "attention");
  if (syncKeys.length > 0 && !syncAllowed)
    throw contractError(
      `flag ${flagNameForWireKeyCore(syncKeys[0] ?? "")} is invalid for bare status; sync flags require --caps or --attention`,
      usage,
    );
  const combos: readonly (readonly [boolean, string])[] = [
    [hasWireKeyCore(wire, "drift") && projections.length > 1, "--drift cannot combine with --caps/--attention/--receipt/--watch"],
    [hasWireKeyCore(wire, "watch") && projections.length > 1, "--watch cannot combine with other status projections"],
    [hasWireKeyCore(wire, "receipt") && syncAllowed, "--receipt cannot combine with --caps/--attention"],
    [
      hasWireKeyCore(wire, "slice") && projections.some((key) => key !== "caps" && key !== "attention"),
      "--slice is invalid with --drift/--receipt/--watch",
    ],
  ];
  assertCombos(combos, usage);
}

const VIEW_BACKED_TARGETS: readonly string[] = ["inbox", "dlq", "quarantined", "ambiguous", "pending_applies"];

const STATIC_PREFIXES: readonly string[] = ["session:", "resource:", "view:"];

const isViewBackedTarget = (target: string): boolean =>
  VIEW_BACKED_TARGETS.includes(target) || (target.includes(":") && !STATIC_PREFIXES.some((prefix) => target.startsWith(prefix)));

function validateInspect(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const usage = "capcli inspect <target>";
  requireArgCore("inspect", positional[0], "<target>", usage, lenient);
  assertNoExtraPositionalCore("inspect", positional, 1, usage);
  const target = positional[0] ?? "";
  if (!hasWireKeyCore(wire, "turns")) rejectFlagsForContextCore("inspect without --turns", wire, ["within", "outcome", "limit"], usage);
  if (hasWireKeyCore(wire, "for") && hasWireKeyCore(wire, "turns"))
    throw contractError("--for is invalid with --turns; --for applies to inspect <cell>", usage);
  const syncKeys = SYNC_KEYS.filter((key) => hasWireKeyCore(wire, key));
  if (syncKeys.length > 0 && !isViewBackedTarget(target) && !hasWireKeyCore(wire, "turns"))
    throw contractError(
      `flag ${flagNameForWireKeyCore(syncKeys[0] ?? "")} is invalid for inspect ${target}; sync flags require a view-backed target or --turns`,
      usage,
    );
}

function validateApply(positional: readonly string[], wire: JcsObject): void {
  const usage = "capcli apply [<bundle-sha>|<bundle-dir>]";
  assertNoExtraPositionalCore("apply", positional, 1, usage);
  const deciding = hasWireKeyCore(wire, "approve") || hasWireKeyCore(wire, "reject");
  const combos: readonly (readonly [boolean, string])[] = [
    [hasWireKeyCore(wire, "approve") && hasWireKeyCore(wire, "reject"), "cannot supply both --approve and --reject"],
    [deciding && positional.length > 0, "--approve/--reject take no positional bundle argument"],
    [
      deciding && (hasWireKeyCore(wire, "stage") || hasWireKeyCore(wire, "dry_run")),
      "--approve/--reject cannot combine with --stage/--dry-run",
    ],
  ];
  assertCombos(combos, usage);
}

function validateVerify(positional: readonly string[], wire: JcsObject): void {
  assertNoExtraPositionalCore("verify", positional, 1, "capcli verify [<cell>]");
  const slice = wire["slice"];
  if (positional[0] !== undefined && typeof slice === "string" && slice !== positional[0])
    throw contractError(
      `positional slice ${JSON.stringify(positional[0])} conflicts with --slice ${JSON.stringify(slice)}`,
      "capcli verify [<cell>]",
    );
}

function assertEmitPositionalCore(positional: readonly string[], wire: JcsObject, usage: string): void {
  if (positional.length > 2) throw contractError(`unexpected positional argument ${JSON.stringify(positional[2])} for emit`, usage);
  if (wire["target"] !== undefined && positional.length > 1 && positional[0] !== wire["target"])
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for emit`, usage);
}

const looksLikeEmitPayload = (value: string): boolean => value.startsWith("{") || value.startsWith("@") || value === "-";

function validateEmit(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const combos: readonly (readonly [boolean, string, string])[] = [
    [
      hasWireKeyCore(wire, "wait") && hasWireKeyCore(wire, "dry_run"),
      "--wait is invalid with --dry-run",
      "capcli emit <target> [payload-json]",
    ],
    [
      hasWireKeyCore(wire, "replay_dlq") && ["fixture", "state", "wait"].some((key) => hasWireKeyCore(wire, key)),
      "--replay-dlq cannot combine with --fixture/--state/--wait",
      "capcli emit --replay-dlq <signal_id>",
    ],
    [
      hasWireKeyCore(wire, "fixture") && (positional.length > 1 || (positional[0] !== undefined && looksLikeEmitPayload(positional[0]))),
      "cannot supply both explicit payload and --fixture; payload comes from the fixture",
      "capcli emit <target> --fixture <name>",
    ],
    [
      hasWireKeyCore(wire, "state") && !hasWireKeyCore(wire, "dry_run"),
      "--state requires --dry-run",
      "capcli emit <target> --dry-run --state @file",
    ],
  ];
  assertCombos(combos);
  const usage = "capcli emit <target> [payload-json]";
  assertEmitPositionalCore(positional, wire, usage);
  const hasTarget =
    positional[0] !== undefined || wire["target"] !== undefined || wire["fixture"] !== undefined || wire["replay_dlq"] !== undefined;
  if (!hasTarget && !lenient)
    throw createCapcliError({ code: "E_NEEDS_INPUT", remedy: `missing <target>; usage: ${usage}`, culprit: "caller", nextCommand: usage });
}

function assertHelpOnlyCore(verb: CapcliVerb, positional: readonly string[], wire: JcsObject): void {
  if (wire["help"] !== true) return;
  const extra = Object.keys(wire).filter((key) => key !== "help" && key !== "format" && hasWireKeyCore(wire, key));
  if (positional.length > 0 || extra.length > 0) {
    const offender = extra[0] !== undefined ? flagNameForWireKeyCore(extra[0]) : JSON.stringify(positional[0]);
    throw contractError(`--help must be the only action flag besides --format for ${verb}; remove ${offender}`, `capcli ${verb} --help`);
  }
}

function assertUniversalApplicability(verb: CapcliVerb, wire: JcsObject): void {
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.verbs !== "universal" || !hasWireKeyCore(wire, spec.wireKey)) continue;
    if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cliFlag} is invalid for ${verb}`, `capcli ${verb} --help`);
  }
}

function validateVerbArgs(
  verb: CapcliVerb,
  positional: readonly string[],
  wire: JcsObject,
  opts?: { readonly allowMissingRequired?: boolean | undefined },
): void {
  const lenient = opts?.allowMissingRequired === true;
  assertHelpOnlyCore(verb, positional, wire);
  if (wire["help"] === true) return;
  if (hasWireKeyCore(wire, "dry_run") && hasWireKeyCore(wire, "confirm"))
    throw contractError("cannot supply both --dry-run and --confirm", `capcli ${verb} --help`);
  assertUniversalApplicability(verb, wire);
  const validators: Readonly<Record<string, () => void>> = {
    permit: () => validatePermitCore(positional, wire, lenient),
    data: () => validateDataCore(positional, wire, lenient),
    init: () => validateInitCore(positional, wire, lenient),
    inspect: () => validateInspect(positional, wire, lenient),
    apply: () => validateApply(positional, wire),
    verify: () => validateVerify(positional, wire),
    emit: () => validateEmit(positional, wire, lenient),
    status: () => {
      assertNoExtraPositionalCore("status", positional, 0, "capcli status");
      validateStatus(wire);
    },
    query: () => {
      requireArgCore("query", positional[0], "<view>", "capcli query <view> [params-json]", lenient);
      assertNoExtraPositionalCore("query", positional, 2, "capcli query <view> [params-json]");
    },
    up: () => {
      assertNoExtraPositionalCore("up", positional, 0, "capcli up");
      validateUpTls(wire);
    },
  };
  const validate = validators[verb];
  if (validate !== undefined) {
    validate();
    return;
  }
  assertNoExtraPositionalCore(verb, positional, 0, `capcli ${verb}`);
}

export const SYNC_ARG_KEYS_CORE: Readonly<Record<string, string>> = {
  format: "format",
  since: "since",
  have: "have",
  repair: "repair",
  fields: "fields",
  budget: "budget",
  after: "after",
  if_state: "ifState",
};

const SYNC_FLAG_BY_KEY: Readonly<Record<string, readonly [CapcliVerb, string]>> = {
  format: ["query", "--format"],
  since: ["query", "--since"],
  have: ["query", "--have"],
  repair: ["query", "--repair"],
  fields: ["query", "--fields"],
  budget: ["query", "--budget"],
  after: ["query", "--after"],
  ifState: ["emit", "--if-state"],
};

const UNSUPPORTED_SYNC_KEYS: Readonly<Record<"mcp" | "transport", readonly string[]>> = {
  mcp: ["plan", "allow_racy_cas", "op_id", "until", "timeout"],
  transport: ["opId", "plan", "allowRacyCas", "until", "timeoutMs", "progressFd"],
};

export function allowedSyncWireKeysCore(verb: CapcliVerb, kind: string): readonly string[] {
  const keys = ["format", "fields", "budget", "after"];
  if (kind === "query") keys.push("since", "have", "repair");
  if (verb === "emit") keys.push("if_state");
  return keys;
}

export function validatedSyncValueCore(syncKey: string, raw: JcsValue, label: "_sync" | "sync"): JcsValue {
  const entry = SYNC_FLAG_BY_KEY[syncKey];
  const spec = entry === undefined ? undefined : findCliFlagSpec(entry[0], entry[1]);
  if (entry === undefined || spec === undefined) throw contractError(`unknown ${label} key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValueCore(spec, raw, entry[0], { strict: true });
}

export interface SyncObjectSpec {
  readonly verb: CapcliVerb;
  readonly kind: string;
  readonly mode: "mcp" | "transport";
}

function assertSyncKeyKnown(spec: SyncObjectSpec, key: string): string {
  if (UNSUPPORTED_SYNC_KEYS[spec.mode].includes(key))
    throw contractError(`unsupported ${spec.mode === "mcp" ? "_sync" : "sync"} key ${JSON.stringify(key)}`);
  if (spec.mode === "transport") {
    if (SYNC_FLAG_BY_KEY[key] === undefined)
      throw contractError(`unknown sync key ${JSON.stringify(key)}${suggestionSuffix(key, Object.keys(SYNC_FLAG_BY_KEY))}`);
    return key;
  }
  const allowed = allowedSyncWireKeysCore(spec.verb, spec.kind);
  if (!allowed.includes(key))
    throw contractError(`unknown _sync key ${JSON.stringify(key)} for ${spec.verb}${suggestionSuffix(key, allowed)}`);
  return SYNC_ARG_KEYS_CORE[key] ?? key;
}

export function validateSyncObjectCore(spec: SyncObjectSpec, rawSync: unknown): Record<string, JcsValue> {
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  if (spec.mode === "mcp" && rawSync === undefined) return {};
  if (spec.mode === "mcp" && rawSync === null) throw contractError("_sync must not be null; omit it instead");
  const raw = rawSync ?? {};
  if (!isJcsObject(raw)) throw contractError(`${label} must be an object`);
  const sync: Record<string, JcsValue> = {};
  for (const [key, value] of objectEntries(raw)) {
    if (spec.mode === "transport" && value === undefined) continue;
    if (value === null) throw contractError(`${label}.${key} must not be null; omit it instead`);
    const syncKey = assertSyncKeyKnown(spec, key);
    sync[syncKey] = validatedSyncValueCore(syncKey, value, label);
  }
  return sync;
}

export function mergeSyncArgsCore(
  sync: Record<string, JcsValue>,
  validatedArgs: Record<string, JcsValue>,
  mode: "mcp" | "transport",
): { readonly args: Record<string, JcsValue>; readonly sync: Record<string, JcsValue> } {
  const label = mode === "mcp" ? "_sync" : "sync";
  const merged: Record<string, JcsValue> = { ...sync };
  const args: Record<string, JcsValue> = mode === "mcp" ? {} : validatedArgs;
  const entries: readonly (readonly [string, JcsValue])[] =
    mode === "mcp"
      ? objectEntries(validatedArgs)
      : objectEntries(SYNC_ARG_KEYS_CORE).flatMap(([argKey]) => {
          const raw = validatedArgs[argKey];
          return raw === undefined ? [] : [[argKey, raw] as const];
        });
  for (const [key, raw] of entries) {
    const syncKey = SYNC_ARG_KEYS_CORE[key];
    if (syncKey === undefined) {
      args[key] = raw;
      continue;
    }
    const value = validatedSyncValueCore(syncKey, raw, label);
    const existing = merged[syncKey];
    if (existing !== undefined && canonicalizeJcs(existing) !== canonicalizeJcs(value))
      throw contractError(`conflicting ${key} argument and ${label}.${mode === "mcp" ? key : syncKey}; supply only one value`);
    merged[syncKey] = value;
  }
  return { args, sync: merged };
}

export const positionalKeysForCore = (verb: CapcliVerb): readonly string[] =>
  (resolveCommandSpec(verb)?.positionalKeys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );

export const specForWireKeyCore = (verb: CapcliVerb, wireKey: string, includeCliOnly = false): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey && (includeCliOnly || spec.cliOnly !== true) && specAppliesToVerb(spec, verb));

function assertKnownArgKey(verb: CapcliVerb, key: string, allowed: ReadonlySet<string>): void {
  if (allowed.has(key)) return;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wireKey === key && spec.cliOnly !== true);
  if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cliFlag} is invalid for ${verb}`);
  throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowed])}`);
}

const assertArgNotNull = (verb: CapcliVerb, key: string, raw: JcsValue | undefined): void => {
  if (raw === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
};

function validatedWireValue(verb: CapcliVerb, key: string, raw: JcsValue, positionalKeys: ReadonlySet<string>): JcsValue {
  const spec = specForWireKeyCore(verb, key);
  if (spec !== undefined && !positionalKeys.has(key)) return validateCliFlagValueCore(spec, raw, verb, { strict: true });
  if (typeof raw !== "string" || raw.length === 0)
    throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
  return spec === undefined ? raw : validateCliFlagValueCore(spec, raw, verb, { strict: true });
}

export interface WireArgsSpec {
  readonly allowedKeys: ReadonlySet<string>;
  readonly skipKeys: readonly string[];
  readonly knownFirst: boolean;
}

export function validateWireArgsCore(verb: CapcliVerb, rawArgs: JcsObject, spec: WireArgsSpec): Record<string, JcsValue> {
  if (spec.knownFirst) {
    for (const key of Object.keys(rawArgs)) {
      assertKnownArgKey(verb, key, spec.allowedKeys);
      assertArgNotNull(verb, key, rawArgs[key]);
    }
  }
  const positionalKeys = new Set(positionalKeysForCore(verb));
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawArgs)) {
    if (!spec.knownFirst) assertKnownArgKey(verb, key, spec.allowedKeys);
    if (spec.skipKeys.includes(key)) continue;
    if (!spec.knownFirst) assertArgNotNull(verb, key, raw);
    if (spec.knownFirst && raw === undefined) continue;
    wire[key] = validatedWireValue(verb, key, raw, positionalKeys);
  }
  return wire;
}

export interface HelpOnlySpec {
  readonly mode: "mcp" | "transport";
  readonly args: JcsObject;
  readonly syncKeys: readonly string[];
  readonly headerKeys: readonly string[];
}

export function assertHelpOnlyWireCore(verb: CapcliVerb, spec: HelpOnlySpec): void {
  const extraArg = Object.keys(spec.args).find(
    (key) => key !== "help" && key !== "format" && !(spec.mode === "mcp" && key === "_sync") && spec.args[key] !== false,
  );
  const extraHeader = spec.headerKeys.find((key) => key !== TRANSPORT_HEADERS.TTY && key !== TRANSPORT_HEADERS.EXPLICIT_FORMAT);
  const extraSync = spec.syncKeys.find((key) => key !== "format" && key !== "budget" && key !== "after");
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  const offender = extraArg ?? extraHeader ?? (extraSync !== undefined ? `${label}.${extraSync}` : undefined);
  if (offender !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format for ${verb}; remove ${offender}; page help with ${label}.after and ${label}.budget`,
    );
}

const REQUIRED_FIRST_POSITIONAL_VERBS: readonly CapcliVerb[] = ["query", "permit", "data", "emit"];

function transportPositional(verb: CapcliVerb, args: JcsObject): readonly string[] {
  const positional: string[] = [];
  let gap = false;
  for (const key of positionalKeysForCore(verb)) {
    const value = args[key];
    if (value === undefined) {
      gap = true;
      continue;
    }
    if (gap) {
      if (positional.length === 0 && REQUIRED_FIRST_POSITIONAL_VERBS.includes(verb)) return [];
      throw contractError(`missing positional argument before ${JSON.stringify(key)} for ${verb}`);
    }
    if (typeof value === "string" && value.length > 0) positional.push(value);
  }
  return positional;
}

export interface TransportArgsInput {
  readonly args: JcsObject;
  readonly sync?: unknown;
  readonly headers?: JcsObject | undefined;
}

export function validateTransportArgs(verb: CapcliVerb, input: TransportArgsInput): Record<string, JcsValue> {
  if (!isJcsObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  const allowedKeys = new Set([
    ...positionalKeysForCore(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cliOnly !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wireKey),
  ]);
  const argsWire = validateWireArgsCore(verb, input.args, { allowedKeys, skipKeys: [], knownFirst: true });
  const headerWire = validatedHeadersCore(verb, input.headers, argsWire);
  const sync = mergeSyncArgsCore(validateSyncObjectCore({ verb, kind: "", mode: "transport" }, input.sync), argsWire, "transport").sync;
  if (input.args["help"] === true) {
    const rawSync: unknown = input.sync ?? {};
    assertHelpOnlyWireCore(verb, {
      mode: "transport",
      args: input.args,
      syncKeys: isJcsObject(rawSync) ? Object.keys(rawSync) : [],
      headerKeys: Object.keys(input.headers ?? {}),
    });
    return sync;
  }
  if (verb === "emit" && input.args["fixture"] !== undefined && input.args["payload"] !== undefined)
    throw contractError("cannot supply both explicit payload and --fixture; payload comes from the fixture");
  const wire: JcsObject = { ...headerWire, ...argsWire };
  validateVerbArgs(verb, transportPositional(verb, input.args), wire);
  return sync;
}

export interface McpArgsResult {
  readonly args: Record<string, JcsValue>;
  readonly sync: Record<string, JcsValue>;
}

export function validateMcpArgsCore(verb: CapcliVerb, argKeys: readonly string[], kind: string, rawArgs: JcsObject): McpArgsResult {
  const sync = validateSyncObjectCore({ verb, kind, mode: "mcp" }, rawArgs["_sync"]);
  const validated = validateWireArgsCore(verb, rawArgs, {
    allowedKeys: new Set([...argKeys, "_sync"]),
    skipKeys: ["_sync"],
    knownFirst: false,
  });
  if (validated["help"] === true) assertHelpOnlyWireCore(verb, { mode: "mcp", args: rawArgs, syncKeys: Object.keys(sync), headerKeys: [] });
  return mergeSyncArgsCore(sync, validated, "mcp");
}

const isFlagBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);

export function bannedFlagsInText(text: string): readonly string[] {
  const found: string[] = [];
  for (const flag of BANNED_FLAGS) {
    for (let from = 0; ; ) {
      const idx = text.indexOf(flag, from);
      if (idx === -1) break;
      if (isFlagBoundary(text[idx - 1]) && isFlagBoundary(text[idx + flag.length])) {
        found.push(flag);
        break;
      }
      from = idx + flag.length;
    }
  }
  return found;
}
