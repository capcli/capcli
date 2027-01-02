import type { CapcliLifecycleVerb, CapcliVerb, CliComboRule, CliCommandSpec, CliFlagSpec } from "./cli.types.js";
import type { CliFlagValueRule, CliSubcommandRules, DataSubcommand, ParsedCommand, PermitSubcommand } from "./cli.types.js";
import type { InitCommandOptions, ScaffoldTargetKind, SharedCommandOptions } from "./cli.types.js";
import type { TransportCapabilities } from "./cli.types.js";
import { FROZEN_LIMITS, JOURNAL_OUTCOMES, MAX_BUDGET_TOKENS, MAX_LIMIT_ROWS, MAX_TURN_BUDGET } from "./constants.core.js";
import { OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./constants.core.js";
import { decodeStruct } from "./decode.core.js";
import type { StructFieldSpec, StructSpec } from "./decode.core.js";
import { contractError } from "./diagnostics.core.js";
import { isModuleIdCore } from "./module.core.js";
import { objectEntries, pickOneOf } from "./record.core.js";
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

type FlagExtra = Omit<CliFlagSpec, "cli_flag" | "wire_key" | "kind" | "verbs" | "description" | "header_key"> & {
  readonly header?: true | undefined;
};

const f = (
  cli_flag: string,
  kind: CliFlagSpec["kind"],
  verbs: CapcliVerb | "universal" | readonly CapcliVerb[],
  description: string,
  extra?: FlagExtra | undefined,
): CliFlagSpec => {
  const wire_key = cli_flag.slice(2).replaceAll("-", "_");
  const { header, ...rest } = extra ?? {};
  return Object.freeze({
    cli_flag,
    wire_key,
    kind,
    verbs: verbs === "universal" ? verbs : Object.freeze(typeof verbs === "string" ? [verbs] : verbs),
    description,
    ...rest,
    ...(header === true ? { header_key: wire_key === "scope_key" ? TRANSPORT_HEADERS.SCOPE : `x-capcli-${wire_key}` } : {}),
    ...(extra?.enum_values !== undefined ? { enum_values: Object.freeze(extra.enum_values) } : {}),
    ...(extra?.universal_verbs !== undefined ? { universal_verbs: Object.freeze(extra.universal_verbs) } : {}),
  });
};

const NO_MCP = ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;
const REMOTE_RPC_VERBS = ["down", "mcp", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;

export const TRANSPORT_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--format", "string", "universal", "output format", { enum_values: OUTPUT_FORMATS, global_value: true }),
  f("--since", "string", ["status", "inspect", "query"], "sync since cursor", { value_rule: "sync_token" }),
  f("--have", "string", ["status", "inspect", "query"], "sync have cursor", { value_rule: "sync_have" }),
  f("--repair", "string", ["status", "inspect", "query"], "sync repair subtree prefix token", {
    value_hint: "<prefix>",
    value_rule: "sync_token",
  }),
  f("--fields", "string_list", ["status", "inspect", "query"], "selected fields", { value_rule: "fields_list" }),
  f("--budget", "number", ["status", "inspect", "query"], "sync budget", { integer: true, min: 1, max: MAX_BUDGET_TOKENS }),
  f("--after", "string", ["status", "inspect", "query"], "pagination after cursor", { value_rule: "after_cursor" }),
  f("--if-state", "string", "emit", "conditional state guard", { value_rule: "sync_token" }),
]);

export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(
  TRANSPORT_FLAG_SPECS.filter((spec) => spec.cli_flag !== "--format" && spec.cli_flag !== "--if-state").map((spec) => spec.cli_flag),
);

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--permit", "string", "universal", "permit token"),
  f("--scope-key", "string", "universal", "tenant scope key", {
    header: true,
    universal_verbs: ["init", "query", "inspect", "emit", "status", "permit", "data"],
    value_rule: "scope_key",
  }),
  f("--intent", "string", "universal", "audit intent", {
    header: true,
    universal_verbs: ["emit", "apply"],
    max: FROZEN_LIMITS.MAX_INTENT_CHARS,
  }),
  f("--corr", "string", "universal", "correlation id", {
    header: true,
    universal_verbs: ["emit"],
    value_rule: "corr_id",
  }),
  f("--pick", "string", "universal", "json field path", {
    header: true,
    universal_verbs: NO_MCP,
    value_rule: "pick_path",
  }),
  f("--out", "string", "universal", "output file", { header: true, universal_verbs: NO_MCP }),
  f("--dry-run", "boolean", "universal", "dry run", {
    header: true,
    universal_verbs: ["init", "emit", "apply", "permit", "data"],
  }),
  f("--confirm", "boolean", "universal", "confirm mutation", {
    header: true,
    universal_verbs: ["emit", "permit", "data"],
  }),
  f("--env", "string", "universal", "runtime environment", {
    header: true,
    enum_values: ["dev", "sim", "prod"],
  }),
  f("--quiet", "boolean", "universal", "suppress output", { header: true }),
  f("--no-color", "boolean", "universal", "disable ANSI color", { header: true }),
  f("--help", "boolean", "universal", "show help"),
  f("--slice", "string", ["init", "status", "verify"], "cell slice", { value_rule: "cell_id" }),
  f("--seed", "boolean", "init", "seed starter workspace"),
  f("--mirror", "string", ["init", "up", "down"], "s3 mirror uri", { value_rule: "mirror_uri" }),
  f("--refresh-surface", "boolean", "init", "reload instance.json and refresh surface files"),
  f("--from-corr", "string", "init", "scaffold from correlation id", {
    value_rule: "id_token",
    value_rule_hint: "expected a correlation id",
  }),
  f("--profile", "string", "init", "built-in init profile", { value_hint: "<name>" }),
  f("--template", "string", "init", "local init template directory", { value_hint: "<dir>" }),
  f("--to-cell", "boolean", "init", "scaffold cell"),
  f("--to-scenario", "boolean", "init", "scaffold scenario"),
  f("--to-fixture", "boolean", "init", "scaffold fixture"),
  f("--to-mock", "boolean", "init", "scaffold mock"),
  f("--openapi", "string", "init", "openapi spec source"),
  f("--ops", "string_list", "init", "selected openapi ops"),
  f("--fetch", "boolean", "init", "fetch remote openapi"),
  f("--attention", "boolean", "status", "triage inbox"),
  f("--caps", "boolean", "status", "capabilities"),
  f("--module", "string", "status", "module id", {
    value_hint: "<id>",
    value_rule: "module_id",
    value_rule_hint: "expected a module id like kb",
  }),
  f("--drift", "boolean", "status", "bundle drift"),
  f("--receipt", "boolean", "status", "last receipt"),
  f("--watch", "boolean", "status", "live refresh"),
  f("--fast", "boolean", "verify", "fast check"),
  f("--contracts-only", "boolean", "verify", "contracts only"),
  f("--infer-rights", "boolean", "verify", "infer rights"),
  f("--no-surface", "boolean", "verify", "skip surface"),
  f("--bundle-out", "string", "verify", "export dir"),
  f("--stage", "boolean", "apply", "stage dry-run"),
  f("--approve", "string", "apply", "approval id", { value_rule: "id_token", value_rule_hint: "expected a pending apply id" }),
  f("--reject", "string", "apply", "reject id", { value_rule: "id_token", value_rule_hint: "expected a pending apply id" }),
  f("--session", "string", ["status", "inspect", "emit"], "session audit label", {
    header: true,
    value_rule: "session_label",
    max: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
  }),
  f("--for", "string", "inspect", "target permit for coverage", {
    value_rule: "id_token",
    value_rule_hint: "expected a permit id",
  }),
  f("--turns", "boolean", "inspect", "list journal turns"),
  f("--within", "string", "inspect", "journal lookback duration", { value_rule: "within_duration" }),
  f("--outcome", "string", "inspect", "filter turns by outcome", { enum_values: JOURNAL_OUTCOMES }),
  f("--limit", "number", "inspect", "max rows returned", { integer: true, min: 1, max: MAX_LIMIT_ROWS }),
  f("--target", "string", "emit", "explicit target"),
  f("--expected-epoch", "number", "emit", "epoch guard", { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER }),
  f("--dedup-key", "string", "emit", "idempotency key", { value_rule: "idempotency_key" }),
  f("--wait", "boolean", ["emit", "permit"], "wait for settle"),
  f("--replay-dlq", "string", "emit", "dlq signal id", { value_rule: "id_token", value_rule_hint: "expected a signal id" }),
  f("--fixture", "string", "emit", "cell fixture name", {
    value_rule: "id_token",
    value_rule_hint: "expected a fixture name",
  }),
  f("--state", "string", "emit", "dry-run pre-state json or @file"),
  f("--principal", "string", "permit", "principal class", { enum_values: ["human", "agent", "service"] }),
  f("--taint", "string", "permit", "taint class", { enum_values: ["clean", "untrusted"] }),
  f("--rights", "string_list", "permit", "comma-separated rights"),
  f("--turn-budget", "number", "permit", "turn budget", { integer: true, min: 1, max: MAX_TURN_BUDGET }),
  f("--webhook", "string", "permit", "webhook resource", { value_rule: "cell_id", value_rule_hint: "expected a resource id" }),
  f("--note", "string", "permit", "approval note"),
  f(
    "--secret-value",
    "string",
    "permit",
    "secret value read from client stdin and carried in the RPC payload for permit secret-set; never an argv flag",
    {
      wire_only: true,
    },
  ),
  f("--mime", "string", "data", "blob mime", { value_rule: "mime_type" }),
  f("--drop-poison", "boolean", "data", "drop poisoned signal"),
  f("--resolution", "string", "data", "reconcile resolution", { enum_values: ["ok", "fail"] }),
  f("--payload", "string", "data", "reconcile payload"),
  f("--recovery", "boolean", "up", "recovery readonly mode"),
  f("--webhook-addr", "string", "up", "webhook bind address"),
  f("--rpc-addr", "string", ["init", "up"], "rpc bind address", { value_rule: "rpc_addr" }),
  f("--rpc-addr", "string", REMOTE_RPC_VERBS, "daemon rpc endpoint", { cli_only: true, value_rule: "rpc_addr" }),
  f("--rpc-tls-cert", "string", "up", "rpc TLS certificate file or PEM", { cli_only: true }),
  f("--rpc-tls-key", "string", "up", "rpc TLS private key file or PEM", { cli_only: true }),
  f("--rpc-tls-ca", "string", "up", "rpc TLS client CA file or PEM for mTLS", { cli_only: true }),
  f("--rpc-allow-plaintext-nonloopback", "boolean", "up", "allow plaintext non-loopback rpc/webhook bind", { cli_only: true }),
  f("--mcp-addr", "string", "mcp", "mcp streamable http bind address"),
  ...TRANSPORT_FLAG_SPECS,
  f("--state-dir", "string", "universal", "state directory", { value_hint: "<path>", cli_only: true, global_value: true }),
]);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

interface ValueRuleDef {
  readonly re?: RegExp;
  readonly test?: (raw: string) => boolean;
  readonly hint: string;
  readonly message?: ((flag: string, raw: string) => string) | undefined;
}

const isRpcAddr = (raw: string): boolean => {
  try {
    normalizeRpcAddrCore(raw, { allow_https: true });
    return true;
  } catch {
    return false;
  }
};

export const VALUE_RULES: Readonly<Record<CliFlagValueRule, ValueRuleDef>> = Object.freeze({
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
  rpc_addr: { test: (raw) => isRpcAddr(raw), hint: RPC_ADDR_HINT },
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

export const wireStr = (wire: JcsObject, key: string): string | undefined =>
  typeof wire[key] === "string" && wire[key].length > 0 ? wire[key] : undefined;

const forbidTogether = (keys: readonly string[], message: string, usage: string): CliComboRule => ({
  kind: "forbid_together",
  keys,
  message,
  usage,
});
const forbidAnyWith = (key: string, others: readonly string[], message: string, usage: string): CliComboRule => ({
  kind: "forbid_any_with",
  key,
  others,
  message,
  usage,
});
const requiresAny = (key: string, requires: readonly string[], message: string, usage: string): CliComboRule => ({
  kind: "requires_any",
  key,
  requires,
  message,
  usage,
});
const forbidPositionalWithKeys = (keys: readonly string[], message: string, usage: string): CliComboRule => ({
  kind: "forbid_positional_with_keys",
  keys,
  message,
  usage,
});
const forbidPayloadPositionalWith = (key: string, message: string, usage: string): CliComboRule => ({
  kind: "forbid_payload_positional_with",
  key,
  message,
  usage,
});

export const CLI_COMBO_RULES: Readonly<Partial<Record<CapcliVerb, readonly CliComboRule[]>>> = Object.freeze({
  up: Object.freeze([
    requiresAny("rpc_tls_cert", ["rpc_tls_key"], "--rpc-tls-cert and --rpc-tls-key must be supplied together", "capcli up --help"),
    requiresAny("rpc_tls_key", ["rpc_tls_cert"], "--rpc-tls-cert and --rpc-tls-key must be supplied together", "capcli up --help"),
    requiresAny("rpc_tls_ca", ["rpc_tls_cert"], "--rpc-tls-ca requires --rpc-tls-cert and --rpc-tls-key", "capcli up --help"),
  ] as const),
  status: Object.freeze([
    forbidAnyWith(
      "drift",
      ["caps", "attention", "receipt", "watch"],
      "--drift cannot combine with --caps/--attention/--receipt/--watch",
      "capcli status [flags]",
    ),
    forbidAnyWith(
      "watch",
      ["caps", "attention", "drift", "receipt"],
      "--watch cannot combine with other status projections",
      "capcli status [flags]",
    ),
    forbidAnyWith("receipt", ["caps", "attention"], "--receipt cannot combine with --caps/--attention", "capcli status [flags]"),
    requiresAny("module", ["caps"], "--module requires --caps", "capcli status --caps --module <id>"),
    forbidAnyWith("slice", ["drift", "receipt", "watch"], "--slice is invalid with --drift/--receipt/--watch", "capcli status [flags]"),
  ] as const),
  apply: Object.freeze([
    forbidTogether(["approve", "reject"], "cannot supply both --approve and --reject", "capcli apply [<bundle-sha>|<bundle-dir>]"),
    forbidPositionalWithKeys(
      ["approve", "reject"],
      "--approve/--reject take no positional bundle argument",
      "capcli apply [<bundle-sha>|<bundle-dir>]",
    ),
    forbidAnyWith(
      "approve",
      ["stage", "dry_run"],
      "--approve/--reject cannot combine with --stage/--dry-run",
      "capcli apply [<bundle-sha>|<bundle-dir>]",
    ),
    forbidAnyWith(
      "reject",
      ["stage", "dry_run"],
      "--approve/--reject cannot combine with --stage/--dry-run",
      "capcli apply [<bundle-sha>|<bundle-dir>]",
    ),
  ] as const),
  emit: Object.freeze([
    forbidTogether(["wait", "dry_run"], "--wait is invalid with --dry-run", "capcli emit <target> [payload-json]"),
    forbidAnyWith(
      "replay_dlq",
      ["fixture", "state", "wait"],
      "--replay-dlq cannot combine with --fixture/--state/--wait",
      "capcli emit --replay-dlq <signal_id>",
    ),
    forbidPayloadPositionalWith(
      "fixture",
      "cannot supply both explicit payload and --fixture; payload comes from the fixture",
      "capcli emit <target> --fixture <name>",
    ),
    requiresAny("state", ["dry_run"], "--state requires --dry-run", "capcli emit <target> --dry-run --state @file"),
  ] as const),
});

export const CLI_SUBCOMMAND_RULES: Readonly<Record<"permit" | "data", CliSubcommandRules>> = {
  permit: {
    subs: PERMIT_SUBCOMMANDS,
    no_arg: ["list", "grant"],
    optional_arg: ["secret-reload"],
    context: [
      [["grant"], ["principal", "taint", "rights", "turn_budget", "webhook"]],
      [["approve"], ["note", "wait"]],
      [["grant", "revoke"], ["dry_run"]],
      [["revoke"], ["confirm"]],
      [["secret-set"], ["secret_value"]],
    ],
  },
  data: {
    subs: DATA_SUBCOMMANDS,
    no_arg: [],
    optional_arg: ["backup"],
    context: [
      [["blob-put"], ["mime"]],
      [["repair"], ["drop_poison"]],
      [["reconcile-io"], ["resolution", "payload"]],
      [["backup", "restore", "blob-put", "blob-get"], ["dry_run"]],
      [["restore", "repair", "reconcile-io"], ["confirm"]],
    ],
  },
};

export const positionalKeysForCore = (verb: CapcliVerb): readonly string[] =>
  (resolveCommandSpec(verb)?.positional_keys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );

export const specForWireKeyCore = (verb: CapcliVerb, wire_key: string, includeCliOnly = false): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wire_key === wire_key && (includeCliOnly || spec.cli_only !== true) && specAppliesToVerb(spec, verb));

const OPTION_KEYS: Readonly<Record<CapcliVerb | "shared", readonly string[]>> = {
  shared: ["env", "permit", "scope_key", "intent", "corr", "pick", "out", "quiet", "no_color", "dry_run", "confirm", "help", "session"],
  init: ["slice", "seed", "mirror", "refresh_surface", "from_corr", "openapi", "ops", "fetch", "rpc_addr", "profile", "template"],
  up: ["mirror", "recovery", "webhook_addr", "rpc_addr"],
  down: ["mirror"],
  mcp: ["mcp_addr"],
  status: ["module", "slice", "attention", "caps", "drift", "receipt", "watch"],
  inspect: ["for_permit", "turns", "within", "outcome", "limit"],
  query: [],
  emit: ["target", "expected_epoch", "dedup_key", "wait", "replay_dlq", "fixture", "state"],
  verify: ["slice", "fast", "contracts_only", "infer_rights", "no_surface", "bundle_out"],
  apply: ["stage", "approve", "reject"],
  permit: ["principal", "taint", "rights", "turn_budget", "webhook", "note", "wait", "dedup_key", "secret_value"],
  data: ["mime", "drop_poison", "resolution", "payload"],
};

const REQUIRED_BOOLEAN_OPTIONS: readonly string[] = Object.freeze(["quiet", "no_color", "dry_run", "confirm"]);

const optionFieldSpec = (verb: CapcliVerb | "shared", key: string): StructFieldSpec => {
  const wire_key = key === "for_permit" ? "for" : key;
  const spec =
    CLI_FLAG_SPECS.find((candidate) => candidate.wire_key === wire_key && (verb === "shared" || specAppliesToVerb(candidate, verb))) ??
    CLI_FLAG_SPECS.find((candidate) => candidate.wire_key === wire_key);
  if (spec === undefined) throw contractError(`option ${key} has no flag spec`);
  if (spec.enum_values !== undefined) return { kind: "enum", optional: true, values: spec.enum_values };
  if (spec.kind === "boolean") return REQUIRED_BOOLEAN_OPTIONS.includes(key) ? { kind: "boolean" } : { kind: "boolean", optional: true };
  if (spec.kind === "number") return { kind: "number", optional: true };
  if (spec.kind === "string_list") return { kind: "array", optional: true, items: { kind: "string" } };
  return { kind: "string", optional: true, non_empty: true };
};

const optionSpecOf = (verb: CapcliVerb | "shared"): StructSpec =>
  Object.fromEntries(OPTION_KEYS[verb].map((key) => [key, optionFieldSpec(verb, key)]));

const SHARED_OPTION_SPEC: StructSpec = optionSpecOf("shared");

function optionSpecs(): Readonly<Record<CapcliVerb, StructSpec>>;
function optionSpecs(): Readonly<Record<string, StructSpec>> {
  return Object.fromEntries(CLI_COMMAND_SPECS.map((spec) => [spec.verb, optionSpecOf(spec.verb)]));
}

const OPTION_SPECS: Readonly<Record<CapcliVerb, StructSpec>> = optionSpecs();

function decodeOptions<T extends SharedCommandOptions>(args: JcsObject, spec: StructSpec): T;
function decodeOptions(args: JcsObject, spec: StructSpec): Readonly<Record<string, unknown>> {
  const subset: Record<string, JcsValue> = {};
  for (const [key, field] of objectEntries(spec)) {
    const value = args[key === "for_permit" ? "for" : key];
    if (value !== undefined) subset[key] = value;
    else if (field.kind === "boolean" && field.optional !== true) subset[key] = false;
  }
  return decodeStruct(subset, spec, { label: "argument" });
}

const scaffoldKindOf = (args: JcsObject): ScaffoldTargetKind | undefined => {
  const kinds = (
    [
      ["to_cell", "cell"],
      ["to_scenario", "scenario"],
      ["to_fixture", "fixture"],
      ["to_mock", "mock"],
    ] as const
  ).filter(([key]) => {
    const value = args[key];
    if (value !== undefined && typeof value !== "boolean") throw contractError(`argument ${JSON.stringify(key)} must be a boolean`);
    return value === true;
  });
  if (kinds.length > 1) throw contractError("scaffold kind flags are mutually exclusive");
  return kinds[0]?.[1];
};

type ParsedCommandBuilder = (positional: readonly string[], args: JcsObject, shared: SharedCommandOptions) => ParsedCommand;

function parsedBuilder<V extends CapcliVerb>(
  verb: V,
): (positional: readonly string[], args: JcsObject, shared: SharedCommandOptions) => Extract<ParsedCommand, { readonly verb: V }>;
function parsedBuilder(verb: CapcliVerb): unknown {
  return (positional: readonly string[], args: JcsObject, shared: SharedCommandOptions) => ({
    verb,
    positional,
    options: { ...shared, ...decodeOptions<SharedCommandOptions>(args, OPTION_SPECS[verb]) },
  });
}

const PARSED_COMMAND_BUILDERS: Readonly<Record<CapcliVerb, ParsedCommandBuilder>> = {
  init: (positional, args, shared) => ({
    verb: "init",
    positional,
    options: { ...shared, ...decodeOptions<InitCommandOptions>(args, OPTION_SPECS.init), to_kind: scaffoldKindOf(args) },
  }),
  up: parsedBuilder("up"),
  down: parsedBuilder("down"),
  mcp: parsedBuilder("mcp"),
  status: parsedBuilder("status"),
  inspect: parsedBuilder("inspect"),
  query: (positional, _args, shared) => ({ verb: "query", positional, options: shared }),
  emit: parsedBuilder("emit"),
  verify: parsedBuilder("verify"),
  apply: parsedBuilder("apply"),
  permit: parsedBuilder("permit"),
  data: parsedBuilder("data"),
};

export function parsedCommandOfWireCore(verb: CapcliVerb, positional: readonly string[], args: JcsObject): ParsedCommand {
  return PARSED_COMMAND_BUILDERS[verb](positional, args, decodeOptions<SharedCommandOptions>(args, SHARED_OPTION_SPEC));
}

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
