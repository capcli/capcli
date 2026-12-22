import {
  assertCombosCore,
  assertNoExtraPositionalCore,
  contractErrorCore,
  flagNameForWireKeyCore,
  hasWireKeyCore,
  rejectFlagsForContextCore,
  requireArgCore,
  specAppliesToVerbCore,
  suggestionSuffixCore,
  usageErrorCore,
  validateUpTlsCore,
} from "./commands.core.js";
import { CLI_FLAG_SPECS, DATA_SUBCOMMANDS, PERMIT_SUBCOMMANDS } from "./commands.types.js";
import { createCapcliErrorCore } from "./errors.core.js";
import { validateInitCore } from "./init-args.core.js";
import type { CapcliVerb } from "./protocol.types.js";
import type { JcsObject } from "./wire.types.js";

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
    throw contractErrorCore(
      `unknown ${verb} subcommand ${JSON.stringify(sub)}${suggestionSuffixCore(sub, config.subs)}; valid subcommands: ${config.subs.join(", ")}`,
      usage,
    );
  assertNoExtraPositionalCore(verb, positional, 2, usage);
  if (config.noArg.includes(sub) && positional[1] !== undefined)
    throw contractErrorCore(`unexpected positional argument ${JSON.stringify(positional[1])} for ${verb} ${sub}`, usage);
  if (!config.noArg.includes(sub) && !config.optionalArg.includes(sub))
    requireArgCore(`${verb} ${sub}`, positional[1], "<arg>", `capcli ${verb} ${sub} <arg>`, lenient);
  for (const [allowed, keys] of config.context) {
    if (!allowed.includes(sub)) rejectFlagsForContextCore(`${verb} ${sub}`, wire, keys, usage);
  }
  return sub;
}

function validatePermit(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("permit", positional, wire, lenient);
  if (sub === "grant" && !hasWireKeyCore(wire, "rights") && !lenient)
    throw usageErrorCore(
      "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100)",
      "capcli permit grant --rights <a,b>",
    );
}

function validateData(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("data", positional, wire, lenient);
  if (sub === "blob-get" && !hasWireKeyCore(wire, "out") && !hasWireKeyCore(wire, "dry_run") && !lenient)
    throw usageErrorCore("missing --out <file> for data blob-get", "capcli data blob-get <sha256> --out <file>");
}

const SYNC_KEYS: readonly string[] = ["since", "have", "repair", "fields", "budget", "after"];

function validateStatus(wire: JcsObject): void {
  const usage = "capcli status [flags]";
  const projections = ["caps", "attention", "drift", "receipt", "watch"].filter((key) => hasWireKeyCore(wire, key));
  const syncKeys = SYNC_KEYS.filter((key) => hasWireKeyCore(wire, key));
  const syncAllowed = hasWireKeyCore(wire, "caps") || hasWireKeyCore(wire, "attention");
  if (syncKeys.length > 0 && !syncAllowed)
    throw contractErrorCore(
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
  assertCombosCore(combos, usage);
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
    throw contractErrorCore("--for is invalid with --turns; --for applies to inspect <cell>", usage);
  const syncKeys = SYNC_KEYS.filter((key) => hasWireKeyCore(wire, key));
  if (syncKeys.length > 0 && !isViewBackedTarget(target) && !hasWireKeyCore(wire, "turns"))
    throw contractErrorCore(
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
  assertCombosCore(combos, usage);
}

function validateVerify(positional: readonly string[], wire: JcsObject): void {
  assertNoExtraPositionalCore("verify", positional, 1, "capcli verify [<cell>]");
  const slice = wire["slice"];
  if (positional[0] !== undefined && typeof slice === "string" && slice !== positional[0])
    throw contractErrorCore(
      `positional slice ${JSON.stringify(positional[0])} conflicts with --slice ${JSON.stringify(slice)}`,
      "capcli verify [<cell>]",
    );
}

function assertEmitPositionalCore(positional: readonly string[], wire: JcsObject, usage: string): void {
  if (positional.length > 2) throw contractErrorCore(`unexpected positional argument ${JSON.stringify(positional[2])} for emit`, usage);
  if (wire["target"] !== undefined && positional.length > 1 && positional[0] !== wire["target"])
    throw contractErrorCore(`unexpected positional argument ${JSON.stringify(positional[1])} for emit`, usage);
}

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
      hasWireKeyCore(wire, "state") && !hasWireKeyCore(wire, "dry_run"),
      "--state requires --dry-run",
      "capcli emit <target> --dry-run --state @file",
    ],
  ];
  assertCombosCore(combos);
  const usage = "capcli emit <target> [payload-json]";
  assertEmitPositionalCore(positional, wire, usage);
  const hasTarget =
    positional[0] !== undefined || wire["target"] !== undefined || wire["fixture"] !== undefined || wire["replay_dlq"] !== undefined;
  if (!hasTarget && !lenient)
    throw createCapcliErrorCore("E_NEEDS_INPUT", `missing <target>; usage: ${usage}`, "caller", undefined, undefined, usage);
}

function assertUniversalApplicability(verb: CapcliVerb, wire: JcsObject): void {
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.verbs !== "universal" || !hasWireKeyCore(wire, spec.wireKey)) continue;
    if (!specAppliesToVerbCore(spec, verb)) throw contractErrorCore(`flag ${spec.cliFlag} is invalid for ${verb}`, `capcli ${verb} --help`);
  }
}

export function validateVerbArgsCore(
  verb: CapcliVerb,
  positional: readonly string[],
  wire: JcsObject,
  opts?: { readonly allowMissingRequired?: boolean | undefined },
): void {
  const lenient = opts?.allowMissingRequired === true;
  if (hasWireKeyCore(wire, "dry_run") && hasWireKeyCore(wire, "confirm"))
    throw contractErrorCore("cannot supply both --dry-run and --confirm", `capcli ${verb} --help`);
  assertUniversalApplicability(verb, wire);
  const validators: Readonly<Record<string, () => void>> = {
    permit: () => validatePermit(positional, wire, lenient),
    data: () => validateData(positional, wire, lenient),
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
      validateUpTlsCore(wire);
    },
  };
  const validate = validators[verb];
  if (validate !== undefined) {
    validate();
    return;
  }
  assertNoExtraPositionalCore(verb, positional, 0, `capcli ${verb}`);
}
