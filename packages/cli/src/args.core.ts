import { type CapcliVerb, DATA_SUBCOMMANDS, PERMIT_SUBCOMMANDS } from "@capcli/protocol";
import { suggestionSuffixCore } from "@capcli/surface";
import type { JsonObject } from "@dyffr/contracts";
import {
  assertNoExtraPositional,
  contractError,
  flagName,
  has,
  rejectFlagsForContext,
  requireArg,
  usageError,
} from "./arg-helpers.core.js";
import { validateInitCore } from "./init-args.core.js";

type ArgRule = "none" | "required" | "optional";
type ContextRule = readonly [readonly string[], readonly string[]];

const PERMIT_ARG_RULES: Readonly<Record<string, ArgRule>> = {
  list: "none",
  inspect: "required",
  grant: "none",
  revoke: "required",
  "secret-set": "required",
  "secret-reload": "optional",
  approve: "required",
};
const DATA_ARG_RULES: Readonly<Record<string, ArgRule>> = {
  backup: "optional",
  restore: "required",
  "blob-put": "required",
  "blob-get": "required",
  repair: "required",
  "reconcile-io": "required",
};
const PERMIT_CONTEXT: readonly ContextRule[] = [
  [["grant"], ["principal", "taint", "rights", "turn_budget", "webhook"]],
  [["approve"], ["note", "wait"]],
  [["grant", "revoke"], ["dry_run"]],
  [["revoke"], ["confirm"]],
];
const DATA_CONTEXT: readonly ContextRule[] = [
  [["blob-put"], ["mime"]],
  [["repair"], ["drop_poison"]],
  [["reconcile-io"], ["resolution", "payload"]],
  [["backup", "restore", "blob-put", "blob-get"], ["dry_run"]],
  [["restore", "repair", "reconcile-io"], ["confirm"]],
];

function validateSubcommand(
  verb: "permit" | "data",
  positional: readonly string[],
  wire: JsonObject,
  subs: readonly string[],
  rules: Readonly<Record<string, ArgRule>>,
  context: readonly ContextRule[],
): string {
  const usage = `capcli ${verb} <subcommand> [arg]`;
  const sub = positional[0];
  if (sub === undefined) throw usageError("missing <subcommand>", usage);
  if (!subs.some((known) => known === sub))
    throw contractError(
      `unknown ${verb} subcommand ${JSON.stringify(sub)}${suggestionSuffixCore(sub, subs)}; valid subcommands: ${subs.join(", ")}`,
      usage,
    );
  assertNoExtraPositional(verb, positional, 2, usage);
  const rule = rules[sub] ?? "required";
  if (rule === "none" && positional[1] !== undefined)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for ${verb} ${sub}`, usage);
  if (rule === "required") requireArg(`${verb} ${sub}`, positional[1], "<arg>", `capcli ${verb} ${sub} <arg>`);
  for (const [allowed, keys] of context) {
    if (!allowed.includes(sub)) rejectFlagsForContext(`${verb} ${sub}`, wire, keys, usage);
  }
  return sub;
}

function validatePermit(positional: readonly string[], wire: JsonObject): void {
  const sub = validateSubcommand("permit", positional, wire, PERMIT_SUBCOMMANDS, PERMIT_ARG_RULES, PERMIT_CONTEXT);
  if (sub === "grant" && !has(wire, "rights"))
    throw usageError(
      "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100)",
      "capcli permit grant --rights <a,b>",
    );
}

function validateData(positional: readonly string[], wire: JsonObject): void {
  const sub = validateSubcommand("data", positional, wire, DATA_SUBCOMMANDS, DATA_ARG_RULES, DATA_CONTEXT);
  if (sub === "blob-get" && !has(wire, "out") && !has(wire, "dry_run"))
    throw usageError("missing --out <file> for data blob-get", "capcli data blob-get <sha256> --out <file>");
}

function validateStatus(wire: JsonObject): void {
  const usage = "capcli status [flags]";
  const projections = ["caps", "attention", "drift", "receipt", "watch"].filter((key) => has(wire, key));
  const syncKeys = ["since", "have", "repair", "fields", "budget", "after"].filter((key) => has(wire, key));
  const syncAllowed = has(wire, "caps") || has(wire, "attention");
  if (syncKeys.length > 0 && !syncAllowed)
    throw contractError(`flag ${flagName(syncKeys[0] ?? "")} is invalid for bare status; sync flags require --caps or --attention`, usage);
  const combos: readonly (readonly [boolean, string])[] = [
    [has(wire, "drift") && projections.length > 1, "--drift cannot combine with --caps/--attention/--receipt/--watch"],
    [has(wire, "watch") && projections.length > 1, "--watch cannot combine with other status projections"],
    [has(wire, "receipt") && syncAllowed, "--receipt cannot combine with --caps/--attention"],
    [
      has(wire, "slice") && projections.some((key) => key !== "caps" && key !== "attention"),
      "--slice is invalid with --drift/--receipt/--watch",
    ],
  ];
  for (const [bad, message] of combos) {
    if (bad) throw contractError(message, usage);
  }
}

const VIEW_BACKED_TARGETS: readonly string[] = ["inbox", "dlq", "quarantined", "ambiguous", "pending_applies"];
const STATIC_PREFIXES: readonly string[] = ["session:", "resource:", "view:"];

const isViewBackedTarget = (target: string): boolean =>
  VIEW_BACKED_TARGETS.includes(target) || (target.includes(":") && !STATIC_PREFIXES.some((prefix) => target.startsWith(prefix)));

function validateInspect(positional: readonly string[], wire: JsonObject): void {
  const usage = "capcli inspect <target>";
  requireArg("inspect", positional[0], "<target>", usage);
  assertNoExtraPositional("inspect", positional, 1, usage);
  const target = positional[0] ?? "";
  if (!has(wire, "turns")) rejectFlagsForContext("inspect without --turns", wire, ["within", "outcome", "limit"], usage);
  if (has(wire, "for") && has(wire, "turns")) throw contractError("--for is invalid with --turns; --for applies to inspect <cell>", usage);
  const syncKeys = ["since", "have", "repair", "fields", "budget", "after"].filter((key) => has(wire, key));
  if (syncKeys.length > 0 && !isViewBackedTarget(target) && !has(wire, "turns"))
    throw contractError(
      `flag ${flagName(syncKeys[0] ?? "")} is invalid for inspect ${target}; sync flags require a view-backed target or --turns`,
      usage,
    );
}

function validateApply(positional: readonly string[], wire: JsonObject): void {
  const usage = "capcli apply [<bundle-sha>|<bundle-dir>]";
  assertNoExtraPositional("apply", positional, 1, usage);
  const deciding = has(wire, "approve") || has(wire, "reject");
  const combos: readonly (readonly [boolean, string])[] = [
    [has(wire, "approve") && has(wire, "reject"), "cannot supply both --approve and --reject"],
    [deciding && positional.length > 0, "--approve/--reject take no positional bundle argument"],
    [deciding && (has(wire, "stage") || has(wire, "dry_run")), "--approve/--reject cannot combine with --stage/--dry-run"],
  ];
  for (const [bad, message] of combos) {
    if (bad) throw contractError(message, usage);
  }
}

function validateVerify(positional: readonly string[], wire: JsonObject): void {
  assertNoExtraPositional("verify", positional, 1, "capcli verify [<cell>]");
  const slice = wire["slice"];
  if (positional[0] !== undefined && typeof slice === "string" && slice !== positional[0])
    throw contractError(
      `positional slice ${JSON.stringify(positional[0])} conflicts with --slice ${JSON.stringify(slice)}`,
      "capcli verify [<cell>]",
    );
}

function validateEmit(wire: JsonObject): void {
  const combos: readonly (readonly [boolean, string, string])[] = [
    [has(wire, "wait") && has(wire, "dry_run"), "--wait is invalid with --dry-run", "capcli emit <target> [payload-json]"],
    [
      has(wire, "replay_dlq") && ["fixture", "state", "wait"].some((key) => has(wire, key)),
      "--replay-dlq cannot combine with --fixture/--state/--wait",
      "capcli emit --replay-dlq <signal_id>",
    ],
    [has(wire, "state") && !has(wire, "dry_run"), "--state requires --dry-run", "capcli emit <target> --dry-run --state @file"],
  ];
  for (const [bad, message, usage] of combos) {
    if (bad) throw contractError(message, usage);
  }
}

const VERB_VALIDATORS: Readonly<Record<string, (positional: readonly string[], wire: JsonObject) => void>> = {
  permit: validatePermit,
  data: validateData,
  init: validateInitCore,
  inspect: validateInspect,
  apply: validateApply,
  verify: validateVerify,
  emit: (_positional, wire) => validateEmit(wire),
  status: (positional, wire) => {
    assertNoExtraPositional("status", positional, 0, "capcli status");
    validateStatus(wire);
  },
  query: (positional) => {
    requireArg("query", positional[0], "<view>", "capcli query <view> [params-json]");
    assertNoExtraPositional("query", positional, 2, "capcli query <view> [params-json]");
  },
};

export function validateShellArgsCore(verb: CapcliVerb, positional: readonly string[], wire: JsonObject): void {
  if (has(wire, "dry_run") && has(wire, "confirm"))
    throw contractError("cannot supply both --dry-run and --confirm", `capcli ${verb} --help`);
  const validate = VERB_VALIDATORS[verb];
  if (validate !== undefined) {
    validate(positional, wire);
    return;
  }
  assertNoExtraPositional(verb, positional, 0, `capcli ${verb}`);
}
