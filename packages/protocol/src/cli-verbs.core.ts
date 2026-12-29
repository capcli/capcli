import { CLI_FLAG_SPECS, DATA_SUBCOMMANDS, PERMIT_SUBCOMMANDS, specAppliesToVerb, wireStr } from "./cli-flags.core.js";
import { type CapcliDomainError, contractError, createCapcliError } from "./diagnostics.core.js";
import { INIT_PROFILES } from "./enums.core.js";
import { pickOneOf } from "./object.core.js";
import type { CapcliVerb } from "./protocol.types.js";
import { suggestionSuffix } from "./suggest.core.js";
import { isDataRepairTargetCore, isQueryTargetCore } from "./target.core.js";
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
      [["secret-set"], ["secret_value"]],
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
