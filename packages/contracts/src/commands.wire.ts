import type { CapcliVerb, CliCommandSpec, CliFlagSpec, DataSubcommand, PermitSubcommand } from "./contracts.types";

export const BANNED_FLAGS: readonly string[] = ["--force", "--override-budget", "--force-prod", "--verbose"];

export const AXIS_FLAGS: readonly string[] = [
  "--since",
  "--have",
  "--repair",
  "--fields",
  "--budget",
  "--after",
  "--format",
  "--if-state",
];

export const LIFECYCLE_VERBS: readonly CapcliVerb[] = ["init", "up", "down"];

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
  optionKey: string,
  kind: CliFlagSpec["kind"],
  verbs: CliFlagSpec["verbs"],
  description: string,
  extra?: { readonly headerKey?: string; readonly scaffoldKind?: CliFlagSpec["scaffoldKind"] },
): CliFlagSpec => ({ cliFlag, wireKey, optionKey, kind, verbs, description, headerKey: extra?.headerKey, scaffoldKind: extra?.scaffoldKind });

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
  f("--permit", "permit", "permit", "string", "universal", "permit token"),
  f("--scope-key", "scope_key", "scopeKey", "string", "universal", "tenant scope key", { headerKey: "x-capcli-scope" }),
  f("--intent", "intent", "intent", "string", "universal", "audit intent", { headerKey: "x-capcli-intent" }),
  f("--corr", "corr", "corrId", "string", "universal", "correlation id", { headerKey: "x-capcli-corr" }),
  f("--pick", "pick", "pick", "string", "universal", "json field path", { headerKey: "x-capcli-pick" }),
  f("--out", "out", "out", "string", "universal", "output file", { headerKey: "x-capcli-out" }),
  f("--dry-run", "dry_run", "dryRun", "boolean", "universal", "dry run", { headerKey: "x-capcli-dry_run" }),
  f("--confirm", "confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: "x-capcli-confirm" }),
  f("--env", "env", "env", "string", "universal", "runtime environment", { headerKey: "x-capcli-env" }),
  f("--quiet", "quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: "x-capcli-quiet" }),
  f("--no-color", "no_color", "noColor", "boolean", "universal", "disable ANSI color", { headerKey: "x-capcli-no_color" }),
  f("--help", "help", "help", "boolean", "universal", "show help"),
  f("--slice", "slice", "sliceCell", "string", ["init", "status", "verify"], "cell slice"),
  f("--seed", "seed", "seed", "boolean", ["init"], "seed starter workspace"),
  f("--mirror", "mirror", "mirror", "string", ["init", "up", "down"], "s3 mirror uri"),
  f("--refresh-surface", "refresh_surface", "refreshSurface", "boolean", ["init"], "refresh surface files"),
  f("--from-corr", "from_corr", "fromCorr", "string", ["init"], "scaffold from correlation id"),
  f("--to-cell", "to_cell", "toKind", "boolean", ["init"], "scaffold cell", { scaffoldKind: "cell" }),
  f("--to-scenario", "to_scenario", "toKind", "boolean", ["init"], "scaffold scenario", { scaffoldKind: "scenario" }),
  f("--to-fixture", "to_fixture", "toKind", "boolean", ["init"], "scaffold fixture", { scaffoldKind: "fixture" }),
  f("--to-mock", "to_mock", "toKind", "boolean", ["init"], "scaffold mock", { scaffoldKind: "mock" }),
  f("--openapi", "openapi", "openapi", "string", ["init"], "openapi spec source"),
  f("--ops", "ops", "ops", "string_list", ["init"], "selected openapi ops"),
  f("--fetch", "fetch", "fetchRemote", "boolean", ["init"], "fetch remote openapi"),
  f("--infer-from-probe", "infer_from_probe", "inferFromProbe", "string", ["init"], "infer resource from probe corr"),
  f("--attention", "attention", "attention", "boolean", ["status"], "triage inbox"),
  f("--caps", "caps", "caps", "boolean", ["status"], "capabilities"),
  f("--drift", "drift", "drift", "boolean", ["status"], "bundle drift"),
  f("--receipt", "receipt", "receipt", "boolean", ["status"], "last receipt"),
  f("--watch", "watch", "watch", "boolean", ["status"], "live refresh"),
  f("--fast", "fast", "fast", "boolean", ["verify"], "fast check"),
  f("--contracts-only", "contracts_only", "contractsOnly", "boolean", ["verify"], "contracts only"),
  f("--infer-rights", "infer_rights", "inferRights", "boolean", ["verify"], "infer rights"),
  f("--no-surface", "no_surface", "noSurface", "boolean", ["verify"], "skip surface"),
  f("--bundle-out", "bundle_out", "bundleOut", "string", ["verify"], "export dir"),
  f("--stage", "stage", "stageOnly", "boolean", ["apply"], "stage dry-run"),
  f("--approve", "approve", "approveId", "string", ["apply"], "approval id"),
  f("--reject", "reject", "rejectId", "string", ["apply"], "reject id"),
  f("--target", "target", "target", "string", ["emit", "permit", "verify", "apply", "init"], "explicit target"),
  f("--expected-epoch", "expected_epoch", "expectedEpoch", "number", ["emit"], "epoch guard"),
  f("--dedup-key", "dedup_key", "dedupKey", "string", ["emit"], "idempotency key"),
  f("--wait", "wait", "wait", "boolean", ["emit"], "wait for settle"),
  f("--replay-dlq", "replay_dlq", "replayDlq", "string", ["emit"], "dlq signal id"),
  f("--principal", "principal", "principal", "string", ["permit"], "principal class"),
  f("--taint", "taint", "taint", "string", ["permit"], "taint class"),
  f("--rights", "rights", "rights", "string_list", ["permit"], "comma-separated rights"),
  f("--budget", "turn_budget", "turnBudget", "number", ["permit"], "turn budget"),
  f("--webhook-resource", "webhook_resource", "webhookResource", "string", ["permit"], "webhook resource"),
  f("--note", "note", "note", "string", ["permit"], "approval note"),
  f("--mime", "mime", "mime", "string", ["data"], "blob mime"),
  f("--drop-poison", "drop_poison", "dropPoison", "boolean", ["data"], "drop poisoned signal"),
  f("--resolution", "resolution", "resolution", "string", ["data"], "reconcile resolution"),
  f("--payload-json", "payload_json", "payloadJson", "string", ["data"], "reconcile payload"),
  f("--recovery", "recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
  f("--webhook-addr", "webhook_addr", "webhookAddr", "string", ["up"], "webhook bind address"),
  f("--rpc-addr", "rpc_addr", "rpcAddr", "string", ["up"], "rpc bind address"),
];

export const UNIVERSAL_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => s.cliFlag);

export const CLI_COMMAND_SPECS: readonly CliCommandSpec[] = [
  { verb: "init", kind: "lifecycle", description: "initialize workspace or scaffold", positionalKeys: ["target", "arg", "name"], requiredWireKeys: [] },
  { verb: "up", kind: "lifecycle", description: "start daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "down", kind: "lifecycle", description: "stop daemon runtime", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "mcp", kind: "query", description: "serve MCP transport", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "query", kind: "query", description: "query a registered view", positionalKeys: ["view", "params"], requiredWireKeys: ["view"] },
  { verb: "inspect", kind: "query", description: "inspect a target or diagnostic view", positionalKeys: ["target", "arg"], requiredWireKeys: ["target"] },
  { verb: "emit", kind: "mutate", description: "emit a signal to a target", positionalKeys: ["target", "payload"], requiredWireKeys: [] },
  { verb: "status", kind: "query", description: "read principal status", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "verify", kind: "query", description: "verify worktree bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "apply", kind: "mutate", description: "apply a staged bundle", positionalKeys: ["target", "arg"], requiredWireKeys: [] },
  { verb: "permit", kind: "mutate", description: "permit subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
  { verb: "data", kind: "mutate", description: "data subcommand", positionalKeys: ["sub", "arg"], requiredWireKeys: ["sub"] },
];
