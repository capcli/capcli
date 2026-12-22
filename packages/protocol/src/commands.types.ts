import { JOURNAL_OUTCOMES, OUTPUT_FORMATS, TRANSPORT_HEADERS } from "./enums.types.js";
import { FROZEN_LIMITS, TOKEN_CAGE } from "./limits.types.js";
import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types.js";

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

type FlagExtra = Omit<CliFlagSpec, "cliFlag" | "wireKey" | "kind" | "verbs" | "description">;

const f = (
  cliFlag: string,
  wireKey: string,
  kind: CliFlagSpec["kind"],
  verbs: CliFlagSpec["verbs"],
  description: string,
  extra?: FlagExtra,
): CliFlagSpec =>
  Object.freeze({
    cliFlag,
    wireKey,
    kind,
    verbs: verbs === "universal" ? verbs : Object.freeze(verbs),
    description,
    ...extra,
    ...(extra?.enumValues !== undefined ? { enumValues: Object.freeze(extra.enumValues) } : {}),
    ...(extra?.universalVerbs !== undefined ? { universalVerbs: Object.freeze(extra.universalVerbs) } : {}),
  });

const NO_MCP = ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;
const REMOTE_RPC_VERBS = ["down", "mcp", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const;

export const DYFFR_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--format", "format", "string", "universal", "output format", {
    enumValues: OUTPUT_FORMATS,
    globalValue: true,
    universalVerbs: NO_MCP,
  }),
  f("--since", "since", "string", ["status", "inspect", "query"], "sync since cursor", { valueRule: "sync_token" }),
  f("--have", "have", "string", ["status", "inspect", "query"], "sync have cursor", { valueRule: "sync_have" }),
  f("--repair", "repair", "string", ["status", "inspect", "query"], "sync repair subtree prefix token", {
    valueHint: "<prefix>",
    valueRule: "sync_token",
  }),
  f("--fields", "fields", "string_list", ["status", "inspect", "query"], "selected fields", { valueRule: "fields_list" }),
  f("--budget", "budget", "number", ["status", "inspect", "query"], "sync budget", {
    integer: true,
    min: 1,
    max: TOKEN_CAGE.L3_LEAF_TOKENS,
  }),
  f("--after", "after", "string", ["status", "inspect", "query"], "pagination after cursor", { valueRule: "after_cursor" }),
  f("--if-state", "if_state", "string", ["emit"], "conditional state guard", { valueRule: "sync_token" }),
]);

export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(
  DYFFR_FLAG_SPECS.filter((spec) => spec.cliFlag !== "--format" && spec.cliFlag !== "--if-state").map((spec) => spec.cliFlag),
);

export const ALL_DYFFR_FLAGS: readonly string[] = Object.freeze(DYFFR_FLAG_SPECS.map((spec) => spec.cliFlag));

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--permit", "permit", "string", "universal", "permit token"),
  f("--scope-key", "scope_key", "string", "universal", "tenant scope key", {
    headerKey: TRANSPORT_HEADERS.SCOPE,
    universalVerbs: ["init", "query", "inspect", "emit", "status", "permit", "data"],
    valueRule: "scope_key",
  }),
  f("--intent", "intent", "string", "universal", "audit intent", {
    headerKey: TRANSPORT_HEADERS.INTENT,
    universalVerbs: ["emit", "apply"],
    max: FROZEN_LIMITS.MAX_INTENT_CHARS,
  }),
  f("--corr", "corr", "string", "universal", "correlation id", {
    headerKey: TRANSPORT_HEADERS.CORR,
    universalVerbs: ["emit"],
    valueRule: "corr_id",
  }),
  f("--pick", "pick", "string", "universal", "json field path", {
    headerKey: TRANSPORT_HEADERS.PICK,
    universalVerbs: NO_MCP,
    valueRule: "pick_path",
  }),
  f("--out", "out", "string", "universal", "output file", { headerKey: TRANSPORT_HEADERS.OUT, universalVerbs: NO_MCP }),
  f("--dry-run", "dry_run", "boolean", "universal", "dry run", {
    headerKey: TRANSPORT_HEADERS.DRY_RUN,
    universalVerbs: ["init", "emit", "apply", "permit", "data"],
  }),
  f("--confirm", "confirm", "boolean", "universal", "confirm mutation", {
    headerKey: TRANSPORT_HEADERS.CONFIRM,
    universalVerbs: ["emit", "permit", "data"],
  }),
  f("--env", "env", "string", "universal", "runtime environment", {
    headerKey: TRANSPORT_HEADERS.ENV,
    enumValues: ["dev", "sim", "prod"],
  }),
  f("--quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: TRANSPORT_HEADERS.QUIET, universalVerbs: NO_MCP }),
  f("--no-color", "no_color", "boolean", "universal", "disable ANSI color", {
    headerKey: TRANSPORT_HEADERS.NO_COLOR,
    universalVerbs: NO_MCP,
  }),
  f("--help", "help", "boolean", "universal", "show help"),
  f("--slice", "slice", "string", ["init", "status", "verify"], "cell slice", {
    valueRule: "cell_id",
  }),
  f("--seed", "seed", "boolean", ["init"], "seed starter workspace"),
  f("--mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri", {
    valueRule: "mirror_uri",
  }),
  f("--refresh-surface", "refresh_surface", "boolean", ["init"], "refresh surface files"),
  f("--from-corr", "from_corr", "string", ["init"], "scaffold from correlation id", {
    valueRule: "id_token",
    valueRuleHint: "expected a correlation id",
  }),
  f("--to-cell", "to_cell", "boolean", ["init"], "scaffold cell"),
  f("--to-scenario", "to_scenario", "boolean", ["init"], "scaffold scenario"),
  f("--to-fixture", "to_fixture", "boolean", ["init"], "scaffold fixture"),
  f("--to-mock", "to_mock", "boolean", ["init"], "scaffold mock"),
  f("--openapi", "openapi", "string", ["init"], "openapi spec source"),
  f("--ops", "ops", "string_list", ["init"], "selected openapi ops"),
  f("--fetch", "fetch", "boolean", ["init"], "fetch remote openapi"),
  f("--attention", "attention", "boolean", ["status"], "triage inbox"),
  f("--caps", "caps", "boolean", ["status"], "capabilities"),
  f("--drift", "drift", "boolean", ["status"], "bundle drift"),
  f("--receipt", "receipt", "boolean", ["status"], "last receipt"),
  f("--watch", "watch", "boolean", ["status"], "live refresh"),
  f("--fast", "fast", "boolean", ["verify"], "fast check"),
  f("--contracts-only", "contracts_only", "boolean", ["verify"], "contracts only"),
  f("--infer-rights", "infer_rights", "boolean", ["verify"], "infer rights"),
  f("--no-surface", "no_surface", "boolean", ["verify"], "skip surface"),
  f("--bundle-out", "bundle_out", "string", ["verify"], "export dir"),
  f("--stage", "stage", "boolean", ["apply"], "stage dry-run"),
  f("--approve", "approve", "string", ["apply"], "approval id", { valueRule: "id_token", valueRuleHint: "expected a pending apply id" }),
  f("--reject", "reject", "string", ["apply"], "reject id", { valueRule: "id_token", valueRuleHint: "expected a pending apply id" }),
  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label", {
    headerKey: TRANSPORT_HEADERS.SESSION,
    valueRule: "session_label",
    max: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
  }),
  f("--for", "for", "string", ["inspect"], "target permit for coverage", {
    valueRule: "id_token",
    valueRuleHint: "expected a permit id",
  }),
  f("--turns", "turns", "boolean", ["inspect"], "list journal turns"),
  f("--within", "within", "string", ["inspect"], "journal lookback duration", {
    valueRule: "within_duration",
  }),
  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", { enumValues: JOURNAL_OUTCOMES }),
  f("--limit", "limit", "number", ["inspect"], "max rows returned", { integer: true, min: 1, max: FROZEN_LIMITS.MAX_VIEW_ROWS }),
  f("--target", "target", "string", ["emit"], "explicit target"),
  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard", {
    integer: true,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  }),
  f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key", {
    valueRule: "idempotency_key",
  }),
  f("--wait", "wait", "boolean", ["emit", "permit"], "wait for settle"),
  f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id", { valueRule: "id_token", valueRuleHint: "expected a signal id" }),
  f("--fixture", "fixture", "string", ["emit"], "cell fixture name", { valueRule: "id_token", valueRuleHint: "expected a fixture name" }),
  f("--state", "state", "string", ["emit"], "dry-run pre-state json or @file"),
  f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
  f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
  f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
  f("--turn-budget", "turn_budget", "number", ["permit"], "turn budget", { integer: true, min: 1, max: 1_000_000 }),
  f("--webhook", "webhook", "string", ["permit"], "webhook resource", { valueRule: "cell_id", valueRuleHint: "expected a resource id" }),
  f("--note", "note", "string", ["permit"], "approval note"),
  f("--mime", "mime", "string", ["data"], "blob mime", {
    valueRule: "mime_type",
  }),
  f("--drop-poison", "drop_poison", "boolean", ["data"], "drop poisoned signal"),
  f("--resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
  f("--payload", "payload", "string", ["data"], "reconcile payload"),
  f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
  f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
  f("--rpc-addr", "rpc_addr", "string", ["init", "up"], "rpc bind address"),
  f("--rpc-addr", "rpc_addr", "string", REMOTE_RPC_VERBS, "daemon rpc endpoint", { cliOnly: true }),
  f("--rpc-tls-cert", "rpc_tls_cert", "string", ["up"], "rpc TLS certificate file or PEM", { cliOnly: true }),
  f("--rpc-tls-key", "rpc_tls_key", "string", ["up"], "rpc TLS private key file or PEM", { cliOnly: true }),
  f("--rpc-tls-ca", "rpc_tls_ca", "string", ["up"], "rpc TLS client CA file or PEM for mTLS", { cliOnly: true }),
  f(
    "--rpc-allow-plaintext-nonloopback",
    "rpc_allow_plaintext_nonloopback",
    "boolean",
    ["up"],
    "allow plaintext non-loopback rpc/webhook bind",
    {
      cliOnly: true,
    },
  ),
  f("--mcp-addr", "mcp_addr", "string", ["mcp"], "mcp streamable http bind address"),
  ...DYFFR_FLAG_SPECS,
  f("--state-dir", "state_dir", "string", "universal", "state directory", {
    valueHint: "<path>",
    cliOnly: true,
    globalValue: true,
  }),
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
