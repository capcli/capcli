import { CLI_FLAG_SPECS, DATA_SUBCOMMANDS, PERMIT_SUBCOMMANDS, specAppliesToVerb, wireStr } from "./cli-flags.core.js";
import { optField } from "./decode.core.js";
import { contractError, createCapcliError } from "./diagnostics.core.js";
import { INIT_PROFILES } from "./enums.core.js";
import { parseJcs } from "./jcs.core.js";
import { isArrayOf, pickOneOf } from "./object.core.js";
import type { CapcliVerb } from "./protocol.types.js";
import { suggestionSuffix } from "./suggest.core.js";
import { isDataRepairTargetCore, isQueryTargetCore, parseSignalTarget } from "./target.core.js";
import type { JcsObject } from "./wire.types.js";

const INIT_SCAFFOLD_REJECT_KEYS: readonly string[] = Object.freeze([
  "seed",
  "mirror",
  "rpc_addr",
  "slice",
  "refresh_surface",
  "openapi",
  "ops",
  "fetch",
]);

const hasWireKeyCore = (wire: JcsObject, key: string): boolean => wire[key] !== undefined && wire[key] !== false;
const flagNameForWireKeyCore = (key: string): string => `--${key.replaceAll("_", "-")}`;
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
  if (!lenient && (arg === undefined || arg.length === 0))
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: `missing ${label} for ${context}; usage: ${usage}`,
      culprit: "caller",
      nextCommand: usage,
    });
}

interface CliComboRuleBase {
  readonly message: string;
  readonly usage?: string | undefined;
}

export type CliComboRule =
  | (CliComboRuleBase & { readonly kind: "forbid_together"; readonly keys: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_any_with"; readonly key: string; readonly others: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "requires_any"; readonly key: string; readonly requires: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_positional_with_keys"; readonly keys: readonly string[] })
  | (CliComboRuleBase & { readonly kind: "forbid_payload_positional_with"; readonly key: string });

const comboRuleViolated = (rule: CliComboRule, wire: JcsObject, positional: readonly string[]): boolean => {
  if (rule.kind === "forbid_together") return rule.keys.every((key) => hasWireKeyCore(wire, key));
  if (rule.kind === "forbid_any_with") return hasWireKeyCore(wire, rule.key) && rule.others.some((key) => hasWireKeyCore(wire, key));
  if (rule.kind === "requires_any") return hasWireKeyCore(wire, rule.key) && !rule.requires.some((key) => hasWireKeyCore(wire, key));
  if (rule.kind === "forbid_positional_with_keys") return positional.length > 0 && rule.keys.some((key) => hasWireKeyCore(wire, key));
  const first = positional[0];
  return (
    hasWireKeyCore(wire, rule.key) &&
    (positional.length > 1 || (first !== undefined && (first.startsWith("{") || first.startsWith("@") || first === "-")))
  );
};

export function assertCliComboRules(rules: readonly CliComboRule[], wire: JcsObject, positional: readonly string[] = []): void {
  for (const rule of rules) {
    if (comboRuleViolated(rule, wire, positional)) throw contractError(rule.message, rule.usage);
  }
}

export const CLI_COMBO_RULES: Readonly<Partial<Record<CapcliVerb, readonly CliComboRule[]>>> = Object.freeze({
  up: Object.freeze([
    {
      kind: "requires_any",
      key: "rpc_tls_cert",
      requires: ["rpc_tls_key"],
      message: "--rpc-tls-cert and --rpc-tls-key must be supplied together",
      usage: "capcli up --help",
    },
    {
      kind: "requires_any",
      key: "rpc_tls_key",
      requires: ["rpc_tls_cert"],
      message: "--rpc-tls-cert and --rpc-tls-key must be supplied together",
      usage: "capcli up --help",
    },
    {
      kind: "requires_any",
      key: "rpc_tls_ca",
      requires: ["rpc_tls_cert"],
      message: "--rpc-tls-ca requires --rpc-tls-cert and --rpc-tls-key",
      usage: "capcli up --help",
    },
  ] as const),
  status: Object.freeze([
    {
      kind: "forbid_any_with",
      key: "drift",
      others: ["caps", "attention", "receipt", "watch"],
      message: "--drift cannot combine with --caps/--attention/--receipt/--watch",
      usage: "capcli status [flags]",
    },
    {
      kind: "forbid_any_with",
      key: "watch",
      others: ["caps", "attention", "drift", "receipt"],
      message: "--watch cannot combine with other status projections",
      usage: "capcli status [flags]",
    },
    {
      kind: "forbid_any_with",
      key: "receipt",
      others: ["caps", "attention"],
      message: "--receipt cannot combine with --caps/--attention",
      usage: "capcli status [flags]",
    },
    {
      kind: "requires_any",
      key: "module",
      requires: ["caps"],
      message: "--module requires --caps",
      usage: "capcli status --caps --module <id>",
    },
    {
      kind: "forbid_any_with",
      key: "slice",
      others: ["drift", "receipt", "watch"],
      message: "--slice is invalid with --drift/--receipt/--watch",
      usage: "capcli status [flags]",
    },
  ] as const),
  apply: Object.freeze([
    {
      kind: "forbid_together",
      keys: ["approve", "reject"],
      message: "cannot supply both --approve and --reject",
      usage: "capcli apply [<bundle-sha>|<bundle-dir>]",
    },
    {
      kind: "forbid_positional_with_keys",
      keys: ["approve", "reject"],
      message: "--approve/--reject take no positional bundle argument",
      usage: "capcli apply [<bundle-sha>|<bundle-dir>]",
    },
    {
      kind: "forbid_any_with",
      key: "approve",
      others: ["stage", "dry_run"],
      message: "--approve/--reject cannot combine with --stage/--dry-run",
      usage: "capcli apply [<bundle-sha>|<bundle-dir>]",
    },
    {
      kind: "forbid_any_with",
      key: "reject",
      others: ["stage", "dry_run"],
      message: "--approve/--reject cannot combine with --stage/--dry-run",
      usage: "capcli apply [<bundle-sha>|<bundle-dir>]",
    },
  ] as const),
  emit: Object.freeze([
    {
      kind: "forbid_together",
      keys: ["wait", "dry_run"],
      message: "--wait is invalid with --dry-run",
      usage: "capcli emit <target> [payload-json]",
    },
    {
      kind: "forbid_any_with",
      key: "replay_dlq",
      others: ["fixture", "state", "wait"],
      message: "--replay-dlq cannot combine with --fixture/--state/--wait",
      usage: "capcli emit --replay-dlq <signal_id>",
    },
    {
      kind: "forbid_payload_positional_with",
      key: "fixture",
      message: "cannot supply both explicit payload and --fixture; payload comes from the fixture",
      usage: "capcli emit <target> --fixture <name>",
    },
    {
      kind: "requires_any",
      key: "state",
      requires: ["dry_run"],
      message: "--state requires --dry-run",
      usage: "capcli emit <target> --dry-run --state @file",
    },
  ] as const),
});

const isPayloadToken = (value: string): boolean => {
  if (value === "-") return true;
  if (value.startsWith("@")) return value.length > 1;
  try {
    parseJcs(value);
    return true;
  } catch {
    return false;
  }
};

export function resolveEmitPositionals(positional: readonly string[], wire: JcsObject): readonly string[] {
  const targetFlag = typeof wire["target"] === "string" ? wire["target"] : undefined;
  if (targetFlag === undefined) return positional;
  parseSignalTarget(targetFlag);
  const first = positional[0];
  if (first === undefined || isPayloadToken(first)) return positional;
  throw contractError(
    `conflicting emit target: positional ${JSON.stringify(first)} and --target ${JSON.stringify(targetFlag)}; supply only one`,
    "capcli emit <target> [payload-json]",
  );
}

export function validateUpTls(wire: JcsObject): void {
  assertCliComboRules(CLI_COMBO_RULES.up ?? [], wire);
  const cert = wireStr(wire, "rpc_tls_cert");
  const rpcAddr = wireStr(wire, "rpc_addr");
  if (rpcAddr?.startsWith("https://") === true && cert === undefined)
    throw contractError(
      "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      "capcli up --help",
    );
  if (cert !== undefined && (rpcAddr === undefined || !/^https?:\/\//.test(rpcAddr)))
    throw contractError("--rpc-tls-cert/--rpc-tls-key require --rpc-addr http://host:port or https://host:port", "capcli up --help");
}

export type CliContextRule = readonly [readonly string[], readonly string[]];

export interface CliSubcommandRules {
  readonly subs: readonly string[];
  readonly no_arg: readonly string[];
  readonly optional_arg: readonly string[];
  readonly context: readonly CliContextRule[];
}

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

function validateSubcommand(verb: "permit" | "data", positional: readonly string[], wire: JcsObject, lenient: boolean): string | undefined {
  const config = CLI_SUBCOMMAND_RULES[verb];
  const usage = `capcli ${verb} <subcommand> [arg]`;
  const sub = positional[0];
  if (sub === undefined) {
    if (lenient) return undefined;
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: `missing <subcommand>; usage: ${usage}`,
      culprit: "caller",
      nextCommand: usage,
    });
  }
  if (!config.subs.some((known) => known === sub))
    throw contractError(
      `unknown ${verb} subcommand ${JSON.stringify(sub)}${suggestionSuffix(sub, config.subs)}; valid subcommands: ${config.subs.join(", ")}`,
      usage,
    );
  assertNoExtraPositionalCore(verb, positional, 2, usage);
  if (config.no_arg.includes(sub) && positional[1] !== undefined)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for ${verb} ${sub}`, usage);
  if (!config.no_arg.includes(sub) && !config.optional_arg.includes(sub))
    requireArgCore(`${verb} ${sub}`, positional[1], "<arg>", `capcli ${verb} ${sub} <arg>`, lenient);
  for (const [allowed, keys] of config.context) {
    if (!allowed.includes(sub)) rejectFlagsForContextCore(`${verb} ${sub}`, wire, keys, usage);
  }
  return sub;
}

function validatePermitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("permit", positional, wire, lenient);
  if (sub === "revoke" && !hasWireKeyCore(wire, "confirm") && !hasWireKeyCore(wire, "dry_run") && !lenient)
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: "permit revoke requires --dry-run or --confirm; usage: capcli permit revoke <permit_id> --confirm",
      culprit: "caller",
      nextCommand: "capcli permit revoke <permit_id> --confirm",
    });
  if (sub === "grant" && !hasWireKeyCore(wire, "rights") && !lenient)
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy:
        "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100); usage: capcli permit grant --rights <a,b>",
      culprit: "caller",
      nextCommand: "capcli permit grant --rights <a,b>",
    });
}

const hasAnyWireKey = (wire: JcsObject, keys: readonly string[]): boolean => keys.some((key) => hasWireKeyCore(wire, key));

function validateDataCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("data", positional, wire, lenient);
  if (lenient) return;
  if (sub === "blob-get" && !hasAnyWireKey(wire, ["out", "dry_run"]))
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: "missing --out <file> for data blob-get; usage: capcli data blob-get <sha256> --out <file>",
      culprit: "caller",
      nextCommand: "capcli data blob-get <sha256> --out <file>",
    });
  if (sub === "restore" && !hasAnyWireKey(wire, ["confirm", "dry_run"]))
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: "data restore requires --dry-run or --confirm; usage: capcli data restore <snapshot-id|path> --confirm",
      culprit: "caller",
      nextCommand: "capcli data restore <snapshot-id|path> --confirm",
    });
  if ((sub === "repair" || sub === "reconcile-io") && !hasWireKeyCore(wire, "confirm"))
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: `data ${sub} requires --confirm; usage: capcli data ${sub} <arg> --confirm`,
      culprit: "caller",
      nextCommand: `capcli data ${sub} <arg> --confirm`,
    });
  if (sub === "repair" && positional[1] !== undefined && !isDataRepairTargetCore(positional[1]))
    throw contractError(
      `invalid data repair target ${JSON.stringify(positional[1])}; expected <cell[:partition_key]> or <provider>`,
      "capcli data repair <arg> --confirm",
    );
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
    rejectFlagsForContextCore("init --from-corr", wire, INIT_SCAFFOLD_REJECT_KEYS, INIT_USAGE);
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
  rejectFlagsForContextCore("init scaffold", wire, INIT_SCAFFOLD_REJECT_KEYS, INIT_USAGE);
  if (toKindCount > 0 && !hasWireKeyCore(wire, "from_corr")) throw contractError("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitResource(positional: readonly string[], wire: JcsObject, toKindCount: number, lenient: boolean): void {
  assertNoExtraPositionalCore("init", positional, 2, INIT_USAGE);
  requireArgCore("init resource", positional[1], "<id>", "capcli init resource <id> --openapi <file|url>", lenient);
  if (!hasWireKeyCore(wire, "openapi") && !lenient)
    throw createCapcliError({
      code: "E_NEEDS_INPUT",
      remedy: "missing --openapi <file|url> for init resource; usage: capcli init resource <id> --openapi <file|url>",
      culprit: "caller",
      nextCommand: "capcli init resource <id> --openapi <file|url>",
    });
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

function assertInitProfileValue(profile: string | undefined): void {
  if (profile !== undefined && pickOneOf(INIT_PROFILES, profile) === undefined)
    throw contractError(
      `invalid --profile value ${JSON.stringify(profile)}${suggestionSuffix(profile, INIT_PROFILES)}; valid values: ${INIT_PROFILES.join("|")}`,
      INIT_USAGE,
    );
}

function assertInitProfileTemplateContext(flag: string, positional: readonly string[], wire: JcsObject, toKindCount: number): void {
  const head = positional[0];
  if (head !== undefined) throw contractError(`flag ${flag} is invalid with init ${head}; usage: ${INIT_USAGE}`, INIT_USAGE);
  rejectFlagsForContextCore(`init ${flag}`, wire, ["from_corr", "refresh_surface", "slice"], INIT_USAGE);
  if (toKindCount > 0) throw contractError(`scaffold kind flags are invalid with init ${flag}`, INIT_USAGE);
}

function validateInitProfileTemplate(positional: readonly string[], wire: JcsObject, toKindCount: number): boolean {
  const profile = wireStr(wire, "profile");
  const template = wireStr(wire, "template");
  if (wire["profile"] !== undefined && profile === undefined) throw contractError("flag --profile requires a non-empty value", INIT_USAGE);
  if (wire["template"] !== undefined && template === undefined)
    throw contractError("flag --template requires a non-empty value", INIT_USAGE);
  if (profile === undefined && template === undefined) return false;
  if (profile !== undefined && template !== undefined)
    throw contractError("cannot supply both --profile and --template; supply only one", INIT_USAGE);
  const flag = profile !== undefined ? "--profile" : "--template";
  assertInitProfileValue(profile);
  assertInitProfileTemplateContext(flag, positional, wire, toKindCount);
  return true;
}

function validateInitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const toKinds = ["to_cell", "to_scenario", "to_fixture", "to_mock"].filter((key) => hasWireKeyCore(wire, key));
  if (toKinds.length > 1)
    throw contractError(`supply only one scaffold kind flag, got ${toKinds.map(flagNameForWireKeyCore).join(", ")}`, INIT_USAGE);
  if (validateInitProfileTemplate(positional, wire, toKinds.length)) {
    validateInitTail(wire, toKinds.length);
    return;
  }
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
  const syncKeys = SYNC_KEYS.filter((key) => hasWireKeyCore(wire, key));
  const syncAllowed = hasWireKeyCore(wire, "caps") || hasWireKeyCore(wire, "attention");
  if (syncKeys.length > 0 && !syncAllowed)
    throw contractError(
      `flag ${flagNameForWireKeyCore(syncKeys[0] ?? "")} is invalid for bare status; sync flags require --caps or --attention`,
      usage,
    );
  assertCliComboRules(CLI_COMBO_RULES.status ?? [], wire);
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
  assertNoExtraPositionalCore("apply", positional, 1, "capcli apply [<bundle-sha>|<bundle-dir>]");
  assertCliComboRules(CLI_COMBO_RULES.apply ?? [], wire, positional);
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

function validateEmit(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  assertCliComboRules(CLI_COMBO_RULES.emit ?? [], wire, positional);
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
    if (spec.verbs !== "universal" || !hasWireKeyCore(wire, spec.wire_key)) continue;
    if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cli_flag} is invalid for ${verb}`, `capcli ${verb} --help`);
  }
}

export function validateVerbArgs(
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
      if (positional[0] !== undefined && !isQueryTargetCore(positional[0]))
        throw contractError(
          `invalid query target ${JSON.stringify(positional[0])}; expected <view> or <provider>.<view>`,
          "capcli query <view> [params-json]",
        );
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

export interface AxisFlagFields {
  readonly since?: string | undefined;
  readonly have?: string | undefined;
  readonly repair?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
}

export const axisFlagFieldsCore = (wire: JcsObject): AxisFlagFields => {
  const str = (key: string): string | undefined => (typeof wire[key] === "string" ? wire[key] : undefined);
  const fields = wire["fields"];
  return {
    ...optField("since", str("since")),
    ...optField("have", str("have")),
    ...optField("repair", str("repair")),
    ...(isArrayOf(fields) ? { fields: fields.filter((field): field is string => typeof field === "string") } : {}),
    ...(typeof wire["budget"] === "number" ? { budget: wire["budget"] } : {}),
    ...optField("after", str("after")),
  };
};
