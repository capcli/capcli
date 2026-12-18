import { JOURNAL_OUTCOMES, createCapcliError } from "./constants.wire";
import type { CapcliLifecycleVerb, CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./protocol.types";
import type { OutputFormat } from "./system.types";
import type { JcsValue } from "./wire.types";

export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];
export const OUTPUT_FORMATS: readonly OutputFormat[] = ["compact", "json", "human"];
export const VIEW_SYNC_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after"];
export const ALL_DYFFR_FLAGS: readonly string[] = [...VIEW_SYNC_FLAGS, "--format", "--if-state"];

export const LIFECYCLE_VERBS: readonly CapcliLifecycleVerb[] = ["init", "up", "down"];

export const PERMIT_SUBCOMMANDS: Readonly<Record<string, PermitSubcommand>> = {
  list: "list",
  inspect: "inspect",
  grant: "grant",
  revoke: "revoke",
  "secret-set": "secret-set",
  "secret-reload": "secret-reload",
  approve: "approve",
};

export const DATA_SUBCOMMANDS: Readonly<Record<string, DataSubcommand>> = {
  backup: "backup",
  restore: "restore",
  "blob-put": "blob-put",
  "blob-get": "blob-get",
  repair: "repair",
  "reconcile-io": "reconcile-io",
};

const f = (
  cliFlag: string,
  wireKey: string,
  kind: CliFlagSpec["kind"],
  verbs: CliFlagSpec["verbs"],
  description: string,
  extra?: { readonly headerKey?: string; readonly enumValues?: readonly string[] },
): CliFlagSpec => ({
  cliFlag,
  wireKey,
  kind,
  verbs,
  description,
  headerKey: extra?.headerKey,
  enumValues: extra?.enumValues,
});

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
  f("--permit", "permit", "string", "universal", "permit token"),
  f("--scope-key", "scope_key", "string", "universal", "tenant scope key", { headerKey: "x-capcli-scope" }),
  f("--intent", "intent", "string", "universal", "audit intent", { headerKey: "x-capcli-intent" }),
  f("--corr", "corr", "string", "universal", "correlation id", { headerKey: "x-capcli-corr" }),
  f("--pick", "pick", "string", "universal", "json field path", { headerKey: "x-capcli-pick" }),
  f("--out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
  f("--dry-run", "dry_run", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
  f("--confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
  f("--env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env", enumValues: ["dev", "sim", "prod"] }),
  f("--quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
  f("--no-color", "no_color", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
  f("--help", "help", "boolean", "universal", "show help"),
  f("--slice", "slice", "string", ["init", "status", "verify"], "cell slice"),
  f("--seed", "seed", "boolean", ["init"], "seed starter workspace"),
  f("--mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri"),
  f("--refresh-surface", "refresh_surface", "boolean", ["init"], "refresh surface files"),
  f("--from-corr", "from_corr", "string", ["init"], "scaffold from correlation id"),
  f("--to-cell", "to_cell", "boolean", ["init"], "scaffold cell"),
  f("--to-scenario", "to_scenario", "boolean", ["init"], "scaffold scenario"),
  f("--to-fixture", "to_fixture", "boolean", ["init"], "scaffold fixture"),
  f("--to-mock", "to_mock", "boolean", ["init"], "scaffold mock"),
  f("--openapi", "openapi", "string", ["init"], "openapi spec source"),
  f("--ops", "ops", "string_list", ["init"], "selected openapi ops"),
  f("--fetch", "fetch", "boolean", ["init"], "fetch remote openapi"),
  f("--infer-from-probe", "infer_from_probe", "string", ["init"], "infer resource from probe corr"),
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
  f("--approve", "approve", "string", ["apply"], "approval id"),
  f("--reject", "reject", "string", ["apply"], "reject id"),
  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label", { headerKey: "x-capcli-session" }),
  f("--for", "for", "string", ["inspect"], "target permit for coverage"),
  f("--turns", "turns", "boolean", ["inspect"], "list journal turns"),
  f("--within", "within", "string", ["inspect"], "journal lookback duration"),
  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", { enumValues: JOURNAL_OUTCOMES }),
  f("--limit", "limit", "number", ["inspect"], "max rows returned"),
  f("--target", "target", "string", ["emit"], "explicit target"),
  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard"),
  f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
  f("--wait", "wait", "boolean", ["emit", "permit"], "wait for settle"),
  f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
  f("--fixture", "fixture", "string", ["emit"], "cell fixture name"),
  f("--state", "state", "string", ["emit"], "dry-run pre-state json or @file"),
  f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
  f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
  f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
  f("--budget", "turn_budget", "number", ["permit"], "turn budget"),
  f("--webhook", "webhook", "string", ["permit"], "webhook resource"),
  f("--note", "note", "string", ["permit"], "approval note"),
  f("--mime", "mime", "string", ["data"], "blob mime"),
  f("--drop-poison", "drop_poison", "boolean", ["data"], "drop poisoned signal"),
  f("--resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
  f("--payload", "payload", "string", ["data"], "reconcile payload"),
  f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
  f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
  f("--rpc-addr", "rpc_addr", "string", ["up"], "rpc bind address"),
  f("--mcp-addr", "mcp_addr", "string", ["mcp"], "mcp streamable http bind address"),
];

export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
  {
    verb: "init",
    kind: "lifecycle",
    description: "initialize workspace or scaffold",
    positionalKeys: ["target", "arg", "name"],
    requiredWireKeys: [],
  },
  { verb: "up", kind: "lifecycle", description: "start daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "down", kind: "lifecycle", description: "stop daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "mcp", kind: "mcp", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "query", kind: "query", description: "query a registered view", positionalKeys: ["view", "params"], requiredWireKeys: ["view"] },
  {
    verb: "inspect",
    kind: "query",
    description: "inspect a target or diagnostic view",
    positionalKeys: ["target", "arg"],
    requiredWireKeys: ["target"],
  },
  { verb: "emit", kind: "mutate", description: "emit a signal to a target", positionalKeys: ["target", "payload"], requiredWireKeys: [] },
  { verb: "status", kind: "query", description: "read principal status", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "verify", kind: "query", description: "verify worktree bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "apply", kind: "mutate", description: "apply a staged bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "permit", kind: "mutate", description: "permit subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
  { verb: "data", kind: "mutate", description: "data subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
];

export function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === "string" && OUTPUT_FORMATS.includes(value as OutputFormat);
}

export function resolveCommandSpec(verb: string | undefined): CliCommandSpec | undefined {
  return CLI_COMMAND_SPECS.find((c) => c.verb === verb);
}

export function findCliFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
  return (
    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb)) ??
    CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal")
  );
}

export function coerceCliFlagValue(spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined {
  if (raw === undefined) return undefined;
  if (spec.kind === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === "false") return raw === "true";
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
  }
  if (spec.kind === "number") {
    const parsed = typeof raw === "number" ? raw : typeof raw === "string" && raw.length > 0 ? Number(raw) : Number.NaN;
    if (!Number.isFinite(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite number`);
    return parsed;
  }
  if (spec.kind === "string_list") {
    if (Array.isArray(raw)) {
      if (raw.some((item) => typeof item !== "string")) {
        throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
      }
      return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
    }
    if (typeof raw === "string") return raw.split(",").filter((s) => s.length > 0);
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
  }
  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
  }
  return raw;
}
