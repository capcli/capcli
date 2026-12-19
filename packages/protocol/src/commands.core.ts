import { JOURNAL_OUTCOMES } from "./enums.core.js";
import { TRANSPORT_HEADERS } from "./enums.core.js";
import { OUTPUT_FORMATS } from "./enums.core.js";
import { createCapcliError } from "./errors.core.js";
import type {
  CapcliLifecycleVerb,
  CapcliVerb,
  CliCommandSpec,
  CliFlagSpec,
  CliFlagValueKind,
  DataSubcommand,
  PermitSubcommand,
} from "./protocol.types.js";
import type { JcsValue } from "./wire.types.js";

const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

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

const f = (
  cliFlag: string,
  wireKey: string,
  kind: CliFlagSpec["kind"],
  verbs: CliFlagSpec["verbs"],
  description: string,
  extra?: { readonly headerKey?: string; readonly enumValues?: readonly string[]; readonly integer?: true; readonly min?: number },
): CliFlagSpec =>
  Object.freeze({
    cliFlag,
    wireKey,
    kind,
    verbs: verbs === "universal" ? verbs : Object.freeze(verbs),
    description,
    ...(extra?.headerKey !== undefined ? { headerKey: extra.headerKey } : {}),
    ...(extra?.enumValues !== undefined ? { enumValues: Object.freeze(extra.enumValues) } : {}),
    ...(extra?.integer !== undefined ? { integer: extra.integer } : {}),
    ...(extra?.min !== undefined ? { min: extra.min } : {}),
  });

export const DYFFR_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--format", "format", "string", "universal", "output format", {
    headerKey: TRANSPORT_HEADERS.EXPLICIT_FORMAT,
    enumValues: OUTPUT_FORMATS,
  }),
  f("--since", "since", "string", ["emit", "status", "inspect", "query"], "sync since cursor"),
  f("--have", "have", "string", ["emit", "status", "inspect", "query"], "sync have cursor"),
  f("--repair", "repair", "boolean", ["emit", "status", "inspect", "query"], "repair sync cache"),
  f("--fields", "fields", "string_list", ["emit", "status", "inspect", "query"], "selected fields"),
  f("--budget", "budget", "number", ["emit", "status", "inspect", "query"], "sync budget", { integer: true, min: 1 }),
  f("--after", "after", "string", ["emit", "status", "inspect", "query"], "pagination after cursor"),
  f("--if-state", "if_state", "string", ["emit", "status", "inspect", "query"], "conditional state guard"),
]);

export const VIEW_SYNC_FLAGS: readonly string[] = Object.freeze(
  DYFFR_FLAG_SPECS.filter((spec) => spec.cliFlag !== "--format" && spec.cliFlag !== "--if-state").map((spec) => spec.cliFlag),
);

export const ALL_DYFFR_FLAGS: readonly string[] = Object.freeze(DYFFR_FLAG_SPECS.map((spec) => spec.cliFlag));

export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = Object.freeze([
  f("--permit", "permit", "string", "universal", "permit token"),
  f("--scope-key", "scope_key", "string", "universal", "tenant scope key", { headerKey: TRANSPORT_HEADERS.SCOPE }),
  f("--intent", "intent", "string", "universal", "audit intent", { headerKey: TRANSPORT_HEADERS.INTENT }),
  f("--corr", "corr", "string", "universal", "correlation id", { headerKey: TRANSPORT_HEADERS.CORR }),
  f("--pick", "pick", "string", "universal", "json field path", { headerKey: TRANSPORT_HEADERS.PICK }),
  f("--out", "out", "string", "universal", "output file", { headerKey: TRANSPORT_HEADERS.OUT }),
  f("--dry-run", "dry_run", "boolean", "universal", "dry run", { headerKey: TRANSPORT_HEADERS.DRY_RUN }),
  f("--confirm", "confirm", "boolean", "universal", "confirm mutation", { headerKey: TRANSPORT_HEADERS.CONFIRM }),
  f("--env", "env", "string", "universal", "runtime environment", {
    headerKey: TRANSPORT_HEADERS.ENV,
    enumValues: ["dev", "sim", "prod"],
  }),
  f("--quiet", "quiet", "boolean", "universal", "suppress output", { headerKey: TRANSPORT_HEADERS.QUIET }),
  f("--no-color", "no_color", "boolean", "universal", "disable ANSI color", { headerKey: TRANSPORT_HEADERS.NO_COLOR }),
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
  f("--session", "session", "string", ["status", "inspect", "emit"], "session audit label", { headerKey: TRANSPORT_HEADERS.SESSION }),
  f("--for", "for", "string", ["inspect"], "target permit for coverage"),
  f("--turns", "turns", "boolean", ["inspect"], "list journal turns"),
  f("--within", "within", "string", ["inspect"], "journal lookback duration"),
  f("--outcome", "outcome", "string", ["inspect"], "filter turns by outcome", { enumValues: JOURNAL_OUTCOMES }),
  f("--limit", "limit", "number", ["inspect"], "max rows returned", { integer: true, min: 1 }),
  f("--target", "target", "string", ["emit"], "explicit target"),
  f("--expected-epoch", "expected_epoch", "number", ["emit"], "epoch guard", { integer: true, min: 0 }),
  f("--dedup-key", "dedup_key", "string", ["emit"], "idempotency key"),
  f("--wait", "wait", "boolean", ["emit", "permit"], "wait for settle"),
  f("--replay-dlq", "replay_dlq", "string", ["emit"], "dlq signal id"),
  f("--fixture", "fixture", "string", ["emit"], "cell fixture name"),
  f("--state", "state", "string", ["emit"], "dry-run pre-state json or @file"),
  f("--principal", "principal", "string", ["permit"], "principal class", { enumValues: ["human", "agent", "service"] }),
  f("--taint", "taint", "string", ["permit"], "taint class", { enumValues: ["clean", "untrusted"] }),
  f("--rights", "rights", "string_list", ["permit"], "comma-separated rights"),
  f("--turn-budget", "turn_budget", "number", ["permit"], "turn budget", { integer: true, min: 1 }),
  f("--webhook", "webhook", "string", ["permit"], "webhook resource"),
  f("--note", "note", "string", ["permit"], "approval note"),
  f("--mime", "mime", "string", ["data"], "blob mime"),
  f("--drop-poison", "drop_poison", "boolean", ["data"], "drop poisoned signal"),
  f("--resolution", "resolution", "string", ["data"], "reconcile resolution", { enumValues: ["ok", "fail"] }),
  f("--payload", "payload", "string", ["data"], "reconcile payload"),
  f("--recovery", "recovery", "boolean", ["up"], "recovery readonly mode"),
  f("--webhook-addr", "webhook_addr", "string", ["up"], "webhook bind address"),
  f("--rpc-addr", "rpc_addr", "string", ["init", "up"], "rpc bind address"),
  f("--mcp-addr", "mcp_addr", "string", ["mcp"], "mcp streamable http bind address"),
  ...DYFFR_FLAG_SPECS,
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

export const isOutputFormat = (value: JcsValue | undefined): value is "compact" | "json" | "human" =>
  typeof value === "string" && OUTPUT_FORMATS.some((fmt) => fmt === value);

export const resolveSubcommand = <T extends string>(list: readonly T[], raw: string): T | undefined => list.find((s) => s === raw);

export const resolveCommandSpec = (verb: string | undefined): CliCommandSpec | undefined =>
  CLI_COMMAND_SPECS.find((spec) => spec.verb === verb);

export const findCliFlagSpec = (verb: CapcliVerb, flagName: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs !== "universal" && s.verbs.includes(verb)) ??
  CLI_FLAG_SPECS.find((s) => s.cliFlag === flagName && s.verbs === "universal");

const coerceNumber = (spec: CliFlagSpec, raw: JcsValue): number => {
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" && DECIMAL_RE.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isFinite(parsed) || Object.is(parsed, -0))
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a finite JCS number`);
  if (spec.integer && !Number.isSafeInteger(parsed))
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires a safe integer`);
  if (spec.min !== undefined && parsed < spec.min)
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} must be >= ${spec.min}`);
  return parsed;
};

const COERCERS: Readonly<Record<CliFlagValueKind, (spec: CliFlagSpec, raw: JcsValue) => JcsValue>> = Object.freeze({
  boolean: (spec, raw) => {
    if (typeof raw === "boolean" || raw === "true" || raw === "false") return raw === true || raw === "true";
    throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires true or false`);
  },
  number: coerceNumber,
  string_list: (spec, raw) => {
    if (typeof raw === "string")
      return Object.freeze(
        raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      );
    if (!Array.isArray(raw)) throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string list`);
    return Object.freeze(
      raw
        .map((item) => {
          if (typeof item !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string[]`);
          return item.trim();
        })
        .filter((s) => s.length > 0),
    );
  },
  string: (spec, raw) => {
    if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `flag ${spec.cliFlag} requires string`);
    if (spec.enumValues !== undefined && !spec.enumValues.includes(raw))
      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${spec.cliFlag} value ${raw}`);
    return raw;
  },
});

export const coerceCliFlagValue = (spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined =>
  raw === undefined ? undefined : COERCERS[spec.kind](spec, raw);

function renderFlagLines(verb: CapcliVerb): readonly string[] {
  const universal: string[] = [];
  const scoped: string[] = [];
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.cliFlag === "--help") continue;
    const applies = spec.verbs === "universal" || spec.verbs.includes(verb);
    if (!applies) continue;
    const valueHint = spec.kind === "boolean" ? "" : spec.kind === "string_list" ? " <a,b>" : " <value>";
    const line = `  ${spec.cliFlag}${valueHint}  ${spec.description}`;
    if (spec.verbs === "universal") universal.push(line);
    else scoped.push(line);
  }
  return [...universal, ...scoped];
}

export function buildHelpText(verb?: CapcliVerb): string {
  if (verb === undefined) {
    const verbLines = CLI_COMMAND_SPECS.map((spec) => `  ${spec.verb.padEnd(8)} ${spec.description}`);
    return [
      "capcli — deterministic signal ledger",
      "",
      "Usage: capcli <verb> [args] [flags]",
      "",
      "Verbs:",
      ...verbLines,
      "",
      `Run "capcli <verb> --help" for verb-specific flags.`,
      "",
    ].join("\n");
  }
  const spec = resolveCommandSpec(verb);
  if (spec === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown verb ${verb}`);
  const positional = spec.positionalKeys.length > 0 ? ` [${spec.positionalKeys.join("] [")}]` : "";
  return [
    `capcli ${verb} — ${spec.description}`,
    "",
    `Usage: capcli ${verb}${positional} [flags]`,
    "",
    "Flags:",
    ...renderFlagLines(verb),
    "",
  ].join("\n");
}
