import { contractError, createCapcliError } from "./diagnostics.core.js";
import { JOURNAL_OUTCOMES, OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./enums.core.js";
import { FROZEN_LIMITS, MAX_BUDGET_TOKENS, MAX_LIMIT_ROWS, MAX_TURN_BUDGET } from "./limits.core.js";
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
  f({
    cliFlag: "--refresh-surface",
    wireKey: "refresh_surface",
    kind: "boolean",
    verbs: ["init"],
    description: "reload instance.json and refresh surface files",
  }),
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
  f({
    cliFlag: "--profile",
    wireKey: "profile",
    kind: "string",
    verbs: ["init"],
    description: "built-in init profile",
    extra: { valueHint: "<name>" },
  }),
  f({
    cliFlag: "--template",
    wireKey: "template",
    kind: "string",
    verbs: ["init"],
    description: "local init template directory",
    extra: { valueHint: "<dir>" },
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
    cliFlag: "--secret-value",
    wireKey: "secret_value",
    kind: "string",
    verbs: ["permit"],
    description: "secret value read from client stdin and carried in the RPC payload for permit secret-set; never an argv flag",
    extra: { wireOnly: true },
  }),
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
  if (!Number.isInteger(parsed) || Object.is(parsed, -0) || parsed < min || parsed > max)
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
  CLI_FLAG_SPECS.find((spec) => spec.wireOnly !== true && spec.cliFlag === flagName && specAppliesToVerb(spec, verb));

export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cliFlag === flag && candidate.verbs === "universal");
  return spec === undefined || specAppliesToVerb(spec, verb);
};

export const acceptedFlagsForVerb = (verb: CapcliVerb): readonly string[] =>
  CLI_FLAG_SPECS.filter((spec) => spec.wireOnly !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.cliFlag);

export const coerceCliFlagValueCore = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : validateCliFlagValueCore(spec, raw);

export const wireStr = (wire: JcsObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;
