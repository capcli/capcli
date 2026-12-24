import { DATA_SUBCOMMANDS, PERMIT_SUBCOMMANDS } from "./commands-spec.core.js";
import { assertNoExtraPositionalCore, hasWireKeyCore, rejectFlagsForContextCore, requireArgCore, usageErrorCore } from "./commands.core.js";
import { contractError } from "./diagnostics.core.js";
import { suggestionSuffix } from "./primitives.core.js";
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

export function validatePermitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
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

export function validateDataCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const sub = validateSubcommand("data", positional, wire, lenient);
  if (lenient) return;
  if (sub === "blob-get" && !hasAnyWireKey(wire, ["out", "dry_run"]))
    throw usageErrorCore("missing --out <file> for data blob-get", "capcli data blob-get <sha256> --out <file>");
  if (sub === "restore" && !hasAnyWireKey(wire, ["confirm", "dry_run"]))
    throw usageErrorCore("data restore requires --dry-run or --confirm", "capcli data restore <snapshot-id|path> --confirm");
  if ((sub === "repair" || sub === "reconcile-io") && !hasWireKeyCore(wire, "confirm"))
    throw usageErrorCore(`data ${sub} requires --confirm`, `capcli data ${sub} <arg> --confirm`);
}
