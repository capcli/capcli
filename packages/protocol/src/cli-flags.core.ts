import { contractError, createCapcliError } from "./diagnostics.core.js";
import { JOURNAL_OUTCOMES, OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./enums.core.js";
import { FROZEN_LIMITS, MAX_BUDGET_TOKENS, MAX_LIMIT_ROWS, MAX_TURN_BUDGET } from "./limits.core.js";
import { isModuleIdCore } from "./module.core.js";
import { isArrayOf, pickOneOf } from "./object.core.js";
import type {
  CapcliLifecycleVerb,
  CapcliVerb,
  CliCommandSpec,
  CliFlagSpec,
  CliFlagValueRule,
  DataSubcommand,
  PermitSubcommand,
} from "./protocol.types.js";
import type { OutputFormat } from "./system.types.js";
import { RPC_ADDR_HINT, normalizeRpcAddrCore } from "./url.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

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
  positional_keys: readonly string[],
  required_wire_keys: readonly string[] = [],
): CliCommandSpec =>
  Object.freeze({
    verb,
    kind,
    description,
    positional_keys: Object.freeze(positional_keys),
    required_wire_keys: Object.freeze(required_wire_keys),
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

type FlagExtra = Omit<CliFlagSpec, "cli_flag" | "wire_key" | "kind" | "verbs" | "description">;

const f = (input: {
  readonly cli_flag: string;
  readonly wire_key: string;
  readonly kind: CliFlagSpec["kind"];
  readonly verbs: CliFlagSpec["verbs"];
  readonly description: string;
  readonly extra?: FlagExtra | undefined;
}): CliFlagSpec => {
  const { cli_flag, wire_key, kind, verbs, description, extra } = input;
  return Object.freeze({
    cli_flag,
    wire_key,
    kind,
    verbs: verbs === "universal" ? verbs : Object.freeze(verbs),
    description,
    ...extra,
    ...(extra?.enum_values !== undefined ? { enum_values: Object.freeze(extra.enum_values) } : {}),
    ...(extra?.universal_verbs !== undefined ? { universal_verbs: Object.freeze(extra.universal_verbs) } : {}),
  });
};

const NO_MCP = ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;
const REMOTE_RPC_VERBS = ["down", "mcp", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;

const TRANSPORT_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f({
    cli_flag: "--format",
    wire_key: "format",
    kind: "string",
    verbs: "universal",
    description: "output format",
    extra: {
      enum_values: OUTPUT_FORMATS,
      global_value: true,
    },
  }),
  f({
    cli_flag: "--since",
    wire_key: "since",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync since cursor",
    extra: { value_rule: "sync_token" },
  }),
  f({
    cli_flag: "--have",
    wire_key: "have",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync have cursor",
    extra: { value_rule: "sync_have" },
  }),
  f({
    cli_flag: "--repair",
    wire_key: "repair",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "sync repair subtree prefix token",
    extra: {
      value_hint: "<prefix>",
      value_rule: "sync_token",
    },
  }),
  f({
    cli_flag: "--fields",
    wire_key: "fields",
    kind: "string_list",
    verbs: ["status", "inspect", "query"],
    description: "selected fields",
    extra: { value_rule: "fields_list" },
  }),
  f({
    cli_flag: "--budget",
    wire_key: "budget",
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
    cli_flag: "--after",
    wire_key: "after",
    kind: "string",
    verbs: ["status", "inspect", "query"],
    description: "pagination after cursor",
    extra: { value_rule: "after_cursor" },
  }),
  f({
    cli_flag: "--if-state",
    wire_key: "if_state",
    kind: "string",
    verbs: ["emit"],
    description: "conditional state guard",
    extra: { value_rule: "sync_token" },
  }),
]);

export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(
  TRANSPORT_FLAG_SPECS.filter((spec) => spec.cli_flag !== "--format" && spec.cli_flag !== "--if-state").map((spec) => spec.cli_flag),
);

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f({ cli_flag: "--permit", wire_key: "permit", kind: "string", verbs: "universal", description: "permit token" }),
  f({
    cli_flag: "--scope-key",
    wire_key: "scope_key",
    kind: "string",
    verbs: "universal",
    description: "tenant scope key",
    extra: {
      header_key: TRANSPORT_HEADERS.SCOPE,
      universal_verbs: ["init", "query", "inspect", "emit", "status", "permit", "data"],
      value_rule: "scope_key",
    },
  }),
  f({
    cli_flag: "--intent",
    wire_key: "intent",
    kind: "string",
    verbs: "universal",
    description: "audit intent",
    extra: {
      header_key: TRANSPORT_HEADERS.INTENT,
      universal_verbs: ["emit", "apply"],
      max: FROZEN_LIMITS.MAX_INTENT_CHARS,
    },
  }),
  f({
    cli_flag: "--corr",
    wire_key: "corr",
    kind: "string",
    verbs: "universal",
    description: "correlation id",
    extra: {
      header_key: TRANSPORT_HEADERS.CORR,
      universal_verbs: ["emit"],
      value_rule: "corr_id",
    },
  }),
  f({
    cli_flag: "--pick",
    wire_key: "pick",
    kind: "string",
    verbs: "universal",
    description: "json field path",
    extra: {
      header_key: TRANSPORT_HEADERS.PICK,
      universal_verbs: NO_MCP,
      value_rule: "pick_path",
    },
  }),
  f({
    cli_flag: "--out",
    wire_key: "out",
    kind: "string",
    verbs: "universal",
    description: "output file",
    extra: { header_key: TRANSPORT_HEADERS.OUT, universal_verbs: NO_MCP },
  }),
  f({
    cli_flag: "--dry-run",
    wire_key: "dry_run",
    kind: "boolean",
    verbs: "universal",
    description: "dry run",
    extra: {
      header_key: TRANSPORT_HEADERS.DRY_RUN,
      universal_verbs: ["init", "emit", "apply", "permit", "data"],
    },
  }),
  f({
    cli_flag: "--confirm",
    wire_key: "confirm",
    kind: "boolean",
    verbs: "universal",
    description: "confirm mutation",
    extra: {
      header_key: TRANSPORT_HEADERS.CONFIRM,
      universal_verbs: ["emit", "permit", "data"],
    },
  }),
  f({
    cli_flag: "--env",
    wire_key: "env",
    kind: "string",
    verbs: "universal",
    description: "runtime environment",
    extra: {
      header_key: TRANSPORT_HEADERS.ENV,
      enum_values: ["dev", "sim", "prod"],
    },
  }),
  f({
    cli_flag: "--quiet",
    wire_key: "quiet",
    kind: "boolean",
    verbs: "universal",
    description: "suppress output",
    extra: { header_key: TRANSPORT_HEADERS.QUIET },
  }),
  f({
    cli_flag: "--no-color",
    wire_key: "no_color",
    kind: "boolean",
    verbs: "universal",
    description: "disable ANSI color",
    extra: {
      header_key: TRANSPORT_HEADERS.NO_COLOR,
    },
  }),
  f({ cli_flag: "--help", wire_key: "help", kind: "boolean", verbs: "universal", description: "show help" }),
  f({
    cli_flag: "--slice",
    wire_key: "slice",
    kind: "string",
    verbs: ["init", "status", "verify"],
    description: "cell slice",
    extra: {
      value_rule: "cell_id",
    },
  }),
  f({ cli_flag: "--seed", wire_key: "seed", kind: "boolean", verbs: ["init"], description: "seed starter workspace" }),
  f({
    cli_flag: "--mirror",
    wire_key: "mirror",
    kind: "string",
    verbs: ["init", "up", "down"],
    description: "s3 mirror uri",
    extra: {
      value_rule: "mirror_uri",
    },
  }),
  f({
    cli_flag: "--refresh-surface",
    wire_key: "refresh_surface",
    kind: "boolean",
    verbs: ["init"],
    description: "reload instance.json and refresh surface files",
  }),
  f({
    cli_flag: "--from-corr",
    wire_key: "from_corr",
    kind: "string",
    verbs: ["init"],
    description: "scaffold from correlation id",
    extra: {
      value_rule: "id_token",
      value_rule_hint: "expected a correlation id",
    },
  }),
  f({
    cli_flag: "--profile",
    wire_key: "profile",
    kind: "string",
    verbs: ["init"],
    description: "built-in init profile",
    extra: { value_hint: "<name>" },
  }),
  f({
    cli_flag: "--template",
    wire_key: "template",
    kind: "string",
    verbs: ["init"],
    description: "local init template directory",
    extra: { value_hint: "<dir>" },
  }),
  f({ cli_flag: "--to-cell", wire_key: "to_cell", kind: "boolean", verbs: ["init"], description: "scaffold cell" }),
  f({ cli_flag: "--to-scenario", wire_key: "to_scenario", kind: "boolean", verbs: ["init"], description: "scaffold scenario" }),
  f({ cli_flag: "--to-fixture", wire_key: "to_fixture", kind: "boolean", verbs: ["init"], description: "scaffold fixture" }),
  f({ cli_flag: "--to-mock", wire_key: "to_mock", kind: "boolean", verbs: ["init"], description: "scaffold mock" }),
  f({ cli_flag: "--openapi", wire_key: "openapi", kind: "string", verbs: ["init"], description: "openapi spec source" }),
  f({ cli_flag: "--ops", wire_key: "ops", kind: "string_list", verbs: ["init"], description: "selected openapi ops" }),
  f({ cli_flag: "--fetch", wire_key: "fetch", kind: "boolean", verbs: ["init"], description: "fetch remote openapi" }),
  f({ cli_flag: "--attention", wire_key: "attention", kind: "boolean", verbs: ["status"], description: "triage inbox" }),
  f({ cli_flag: "--caps", wire_key: "caps", kind: "boolean", verbs: ["status"], description: "capabilities" }),
  f({
    cli_flag: "--module",
    wire_key: "module",
    kind: "string",
    verbs: ["status"],
    description: "module id",
    extra: {
      value_hint: "<id>",
      value_rule: "module_id",
      value_rule_hint: "expected a module id like kb",
    },
  }),
  f({ cli_flag: "--drift", wire_key: "drift", kind: "boolean", verbs: ["status"], description: "bundle drift" }),
  f({ cli_flag: "--receipt", wire_key: "receipt", kind: "boolean", verbs: ["status"], description: "last receipt" }),
  f({ cli_flag: "--watch", wire_key: "watch", kind: "boolean", verbs: ["status"], description: "live refresh" }),
  f({ cli_flag: "--fast", wire_key: "fast", kind: "boolean", verbs: ["verify"], description: "fast check" }),
  f({ cli_flag: "--contracts-only", wire_key: "contracts_only", kind: "boolean", verbs: ["verify"], description: "contracts only" }),
  f({ cli_flag: "--infer-rights", wire_key: "infer_rights", kind: "boolean", verbs: ["verify"], description: "infer rights" }),
  f({ cli_flag: "--no-surface", wire_key: "no_surface", kind: "boolean", verbs: ["verify"], description: "skip surface" }),
  f({ cli_flag: "--bundle-out", wire_key: "bundle_out", kind: "string", verbs: ["verify"], description: "export dir" }),
  f({ cli_flag: "--stage", wire_key: "stage", kind: "boolean", verbs: ["apply"], description: "stage dry-run" }),
  f({
    cli_flag: "--approve",
    wire_key: "approve",
    kind: "string",
    verbs: ["apply"],
    description: "approval id",
    extra: { value_rule: "id_token", value_rule_hint: "expected a pending apply id" },
  }),
  f({
    cli_flag: "--reject",
    wire_key: "reject",
    kind: "string",
    verbs: ["apply"],
    description: "reject id",
    extra: { value_rule: "id_token", value_rule_hint: "expected a pending apply id" },
  }),
  f({
    cli_flag: "--session",
    wire_key: "session",
    kind: "string",
    verbs: ["status", "inspect", "emit"],
    description: "session audit label",
    extra: {
      header_key: TRANSPORT_HEADERS.SESSION,
      value_rule: "session_label",
      max: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    },
  }),
  f({
    cli_flag: "--for",
    wire_key: "for",
    kind: "string",
    verbs: ["inspect"],
    description: "target permit for coverage",
    extra: {
      value_rule: "id_token",
      value_rule_hint: "expected a permit id",
    },
  }),
  f({ cli_flag: "--turns", wire_key: "turns", kind: "boolean", verbs: ["inspect"], description: "list journal turns" }),
  f({
    cli_flag: "--within",
    wire_key: "within",
    kind: "string",
    verbs: ["inspect"],
    description: "journal lookback duration",
    extra: {
      value_rule: "within_duration",
    },
  }),
  f({
    cli_flag: "--outcome",
    wire_key: "outcome",
    kind: "string",
    verbs: ["inspect"],
    description: "filter turns by outcome",
    extra: { enum_values: JOURNAL_OUTCOMES },
  }),
  f({
    cli_flag: "--limit",
    wire_key: "limit",
    kind: "number",
    verbs: ["inspect"],
    description: "max rows returned",
    extra: { integer: true, min: 1, max: MAX_LIMIT_ROWS },
  }),
  f({ cli_flag: "--target", wire_key: "target", kind: "string", verbs: ["emit"], description: "explicit target" }),
  f({
    cli_flag: "--expected-epoch",
    wire_key: "expected_epoch",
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
    cli_flag: "--dedup-key",
    wire_key: "dedup_key",
    kind: "string",
    verbs: ["emit"],
    description: "idempotency key",
    extra: {
      value_rule: "idempotency_key",
    },
  }),
  f({ cli_flag: "--wait", wire_key: "wait", kind: "boolean", verbs: ["emit", "permit"], description: "wait for settle" }),
  f({
    cli_flag: "--replay-dlq",
    wire_key: "replay_dlq",
    kind: "string",
    verbs: ["emit"],
    description: "dlq signal id",
    extra: { value_rule: "id_token", value_rule_hint: "expected a signal id" },
  }),
  f({
    cli_flag: "--fixture",
    wire_key: "fixture",
    kind: "string",
    verbs: ["emit"],
    description: "cell fixture name",
    extra: { value_rule: "id_token", value_rule_hint: "expected a fixture name" },
  }),
  f({ cli_flag: "--state", wire_key: "state", kind: "string", verbs: ["emit"], description: "dry-run pre-state json or @file" }),
  f({
    cli_flag: "--principal",
    wire_key: "principal",
    kind: "string",
    verbs: ["permit"],
    description: "principal class",
    extra: { enum_values: ["human", "agent", "service"] },
  }),
  f({
    cli_flag: "--taint",
    wire_key: "taint",
    kind: "string",
    verbs: ["permit"],
    description: "taint class",
    extra: { enum_values: ["clean", "untrusted"] },
  }),
  f({ cli_flag: "--rights", wire_key: "rights", kind: "string_list", verbs: ["permit"], description: "comma-separated rights" }),
  f({
    cli_flag: "--turn-budget",
    wire_key: "turn_budget",
    kind: "number",
    verbs: ["permit"],
    description: "turn budget",
    extra: { integer: true, min: 1, max: MAX_TURN_BUDGET },
  }),
  f({
    cli_flag: "--webhook",
    wire_key: "webhook",
    kind: "string",
    verbs: ["permit"],
    description: "webhook resource",
    extra: { value_rule: "cell_id", value_rule_hint: "expected a resource id" },
  }),
  f({ cli_flag: "--note", wire_key: "note", kind: "string", verbs: ["permit"], description: "approval note" }),
  f({
    cli_flag: "--secret-value",
    wire_key: "secret_value",
    kind: "string",
    verbs: ["permit"],
    description: "secret value read from client stdin and carried in the RPC payload for permit secret-set; never an argv flag",
    extra: { wire_only: true },
  }),
  f({
    cli_flag: "--mime",
    wire_key: "mime",
    kind: "string",
    verbs: ["data"],
    description: "blob mime",
    extra: {
      value_rule: "mime_type",
    },
  }),
  f({ cli_flag: "--drop-poison", wire_key: "drop_poison", kind: "boolean", verbs: ["data"], description: "drop poisoned signal" }),
  f({
    cli_flag: "--resolution",
    wire_key: "resolution",
    kind: "string",
    verbs: ["data"],
    description: "reconcile resolution",
    extra: { enum_values: ["ok", "fail"] },
  }),
  f({ cli_flag: "--payload", wire_key: "payload", kind: "string", verbs: ["data"], description: "reconcile payload" }),
  f({ cli_flag: "--recovery", wire_key: "recovery", kind: "boolean", verbs: ["up"], description: "recovery readonly mode" }),
  f({ cli_flag: "--webhook-addr", wire_key: "webhook_addr", kind: "string", verbs: ["up"], description: "webhook bind address" }),
  f({
    cli_flag: "--rpc-addr",
    wire_key: "rpc_addr",
    kind: "string",
    verbs: ["init", "up"],
    description: "rpc bind address",
    extra: { value_rule: "rpc_addr" },
  }),
  f({
    cli_flag: "--rpc-addr",
    wire_key: "rpc_addr",
    kind: "string",
    verbs: REMOTE_RPC_VERBS,
    description: "daemon rpc endpoint",
    extra: { cli_only: true, value_rule: "rpc_addr" },
  }),
  f({
    cli_flag: "--rpc-tls-cert",
    wire_key: "rpc_tls_cert",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS certificate file or PEM",
    extra: { cli_only: true },
  }),
  f({
    cli_flag: "--rpc-tls-key",
    wire_key: "rpc_tls_key",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS private key file or PEM",
    extra: { cli_only: true },
  }),
  f({
    cli_flag: "--rpc-tls-ca",
    wire_key: "rpc_tls_ca",
    kind: "string",
    verbs: ["up"],
    description: "rpc TLS client CA file or PEM for mTLS",
    extra: { cli_only: true },
  }),
  f({
    cli_flag: "--rpc-allow-plaintext-nonloopback",
    wire_key: "rpc_allow_plaintext_nonloopback",
    kind: "boolean",
    verbs: ["up"],
    description: "allow plaintext non-loopback rpc/webhook bind",
    extra: {
      cli_only: true,
    },
  }),
  f({ cli_flag: "--mcp-addr", wire_key: "mcp_addr", kind: "string", verbs: ["mcp"], description: "mcp streamable http bind address" }),
  ...TRANSPORT_FLAG_SPECS,
  f({
    cli_flag: "--state-dir",
    wire_key: "state_dir",
    kind: "string",
    verbs: "universal",
    description: "state directory",
    extra: {
      value_hint: "<path>",
      cli_only: true,
      global_value: true,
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
  cell_id: {
    re: /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*(?:__[a-z][a-z0-9]*(?:_[a-z0-9]+)*)?$/,
    hint: "expected a cell id like escrow_order or kb__node",
  },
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
  module_id: { test: (raw) => isModuleIdCore(raw), hint: "expected a module id like kb" },
});

const usageFor = (verb: CapcliVerb | undefined): string | undefined => (verb === undefined ? undefined : `capcli ${verb} --help`);

function assertValueRule(spec: CliFlagSpec, raw: string, verb: CapcliVerb | undefined): void {
  if (spec.value_rule === undefined) return;
  const rule = VALUE_RULES[spec.value_rule];
  if (rule.test !== undefined ? rule.test(raw) : rule.re?.test(raw) === true) return;
  const message =
    rule.message !== undefined
      ? rule.message(spec.cli_flag, raw)
      : `invalid ${spec.cli_flag} value ${JSON.stringify(raw)}; ${spec.value_rule_hint ?? rule.hint}`;
  throw contractError(message, usageFor(verb));
}

function validateBoolean(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (!strict && (raw === "true" || raw === "false")) return raw === "true";
  throw contractError(`invalid ${spec.cli_flag} value ${JSON.stringify(raw)}; valid values: true|false`, usageFor(verb));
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
  if (!Number.isInteger(parsed) || Object.is(parsed, -0) || parsed < min || parsed > max)
    throw contractError(`${spec.cli_flag} must be an integer ${min}..${max}`, usageFor(verb));
  return parsed;
}

function validateUnrangedNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  const parsed = parseDecimalRaw(raw, strict);
  if (!Number.isFinite(parsed) || Object.is(parsed, -0))
    throw contractError(`flag ${spec.cli_flag} requires a finite JCS number`, usageFor(verb));
  if (spec.integer === true && !Number.isSafeInteger(parsed))
    throw contractError(`flag ${spec.cli_flag} requires a safe integer`, usageFor(verb));
  if (spec.min !== undefined && parsed < spec.min) throw contractError(`flag ${spec.cli_flag} must be >= ${spec.min}`, usageFor(verb));
  if (spec.max !== undefined && parsed > spec.max) throw contractError(`flag ${spec.cli_flag} must be <= ${spec.max}`, usageFor(verb));
  return parsed;
}

function validateNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  if (typeof raw === "string" && raw.length === 0) throw contractError(`flag ${spec.cli_flag} requires a non-empty value`, usageFor(verb));
  return spec.min !== undefined && spec.max !== undefined
    ? validateRangedNumber(spec, raw, verb, strict)
    : validateUnrangedNumber(spec, raw, verb, strict);
}

function listItems(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  if (typeof raw === "string" && !strict) return raw.split(",").map((item) => item.trim());
  if (!isArrayOf(raw)) throw contractError(`flag ${spec.cli_flag} requires string[]`, usageFor(verb));
  return raw.map((item) => {
    if (typeof item !== "string") throw contractError(`flag ${spec.cli_flag} requires string[]`, usageFor(verb));
    return strict ? item : item.trim();
  });
}

function validateList(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  const items = listItems(spec, raw, verb, strict);
  if (items.length === 0 || items.some((item) => item.length === 0))
    throw contractError(`flag ${spec.cli_flag} requires a non-empty comma-separated list without empty items`, usageFor(verb));
  if (new Set(items).size !== items.length) throw contractError(`flag ${spec.cli_flag} has duplicate items`, usageFor(verb));
  if (spec.value_rule === "fields_list") {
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
  if (typeof raw !== "string") throw contractError(`flag ${spec.cli_flag} requires string`, usageFor(verb));
  if (raw.length === 0) throw contractError(`flag ${spec.cli_flag} requires a non-empty value`, usageFor(verb));
  if (spec.enum_values !== undefined && !spec.enum_values.includes(raw))
    throw contractError(
      `invalid ${spec.cli_flag} value ${JSON.stringify(raw)}; valid values: ${spec.enum_values.join("|")}`,
      usageFor(verb),
    );
  assertValueRule(spec, raw, verb);
  if (spec.max !== undefined && raw.length > spec.max)
    throw contractError(`${spec.cli_flag} must be at most ${spec.max} chars`, usageFor(verb));
  return raw;
}

export function validateCliFlagValueCore(
  spec: CliFlagSpec,
  raw: JcsValue,
  verb?: CapcliVerb,
  opts?: { readonly strict?: boolean | undefined },
): JcsValue {
  const strict = opts?.strict === true;
  if (raw === null) throw contractError(`flag ${spec.cli_flag} must not be null; omit it instead`, usageFor(verb));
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
  spec.verbs === "universal" ? spec.universal_verbs === undefined || spec.universal_verbs.includes(verb) : spec.verbs.includes(verb);

export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wire_only !== true && spec.cli_flag === flagName && specAppliesToVerb(spec, verb));

export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cli_flag === flag && candidate.verbs === "universal");
  return spec === undefined || specAppliesToVerb(spec, verb);
};

export const acceptedFlagsForVerb = (verb: CapcliVerb): readonly string[] =>
  CLI_FLAG_SPECS.filter((spec) => spec.wire_only !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.cli_flag);

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : validateCliFlagValueCore(spec, raw);

export const wireStr = (wire: JcsObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;
