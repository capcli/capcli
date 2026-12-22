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

function validateInitTail(wire: JsonObject, toKindCount: number, usage: string): void {
  if (has(wire, "refresh_surface")) {
    rejectFlagsForContext(
      "init --refresh-surface",
      wire,
      INIT_MODE_KEYS.filter((k) => k !== "refresh_surface"),
      usage,
    );
    if (toKindCount > 0) throw contractError("scaffold kind flags require init scaffold --from-corr", usage);
    return;
  }
  if (has(wire, "from_corr")) {
    validateInitFromCorr(wire, usage);
    return;
  }
  rejectFlagsForContext("init", wire, ["openapi", "ops", "fetch"], usage);
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", usage);
}

export function validateInitCore(positional: readonly string[], wire: JsonObject): void {
  const usage = "capcli init [scaffold|resource|worktree] [args]";
  const toKinds = ["to_cell", "to_scenario", "to_fixture", "to_mock"].filter((key) => has(wire, key));
  if (toKinds.length > 1) throw contractError(`supply only one scaffold kind flag, got ${toKinds.map(flagName).join(", ")}`, usage);
  const head = positional[0];
  if (head !== undefined && !INIT_HEADS.includes(head))
    throw contractError(`unknown init target ${JSON.stringify(head)}${suggestionSuffixCore(head, INIT_HEADS)}; usage: ${usage}`, usage);
  const byHead: Readonly<Record<string, () => void>> = {
    scaffold: () => validateInitScaffold(positional, wire, toKinds.length, usage),
    resource: () => validateInitResource(positional, wire, toKinds.length, usage),
    worktree: () => validateInitWorktree(positional, wire, toKinds.length, usage),
  };
  const routeKey = head ?? (has(wire, "slice") ? "worktree" : undefined);
  const route = routeKey !== undefined ? byHead[routeKey] : undefined;
  if (route !== undefined) {
    route();
    return;
  }
  validateInitTail(wire, toKinds.length, usage);
}

function validateInitScaffold(positional: readonly string[], wire: JsonObject, toKindCount: number, usage: string): void {
  assertNoExtraPositional("init", positional, 3, usage);
  const kindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
  if (kindPos && positional[2] !== undefined && has(wire, "from_corr"))
    throw contractError("init scaffold --from-corr takes no kind/name positional", usage);
  if (!kindPos && positional[2] !== undefined)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[2])} for init scaffold`, usage);
  rejectFlagsForContext(
    "init scaffold",
    wire,
    ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
    usage,
  );
  if (toKindCount > 0 && !has(wire, "from_corr")) throw contractError("scaffold kind flags require --from-corr", usage);
}

function validateInitResource(positional: readonly string[], wire: JsonObject, toKindCount: number, usage: string): void {
  assertNoExtraPositional("init", positional, 2, usage);
  requireArg("init resource", positional[1], "<id>", "capcli init resource <id> --openapi <file|url>");
  if (!has(wire, "openapi"))
    throw usageError("missing --openapi <file|url> for init resource", "capcli init resource <id> --openapi <file|url>");
  rejectFlagsForContext("init resource", wire, ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "from_corr"], usage);
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", usage);
}

function validateInitWorktree(positional: readonly string[], wire: JsonObject, toKindCount: number, usage: string): void {
  assertNoExtraPositional("init", positional, positional[0] === "worktree" ? 1 : 0, usage);
  rejectFlagsForContext(
    "init worktree",
    wire,
    ["seed", "mirror", "rpc_addr", "refresh_surface", "from_corr", "openapi", "ops", "fetch"],
    usage,
  );
  if (toKindCount > 0) throw contractError("scaffold kind flags require --from-corr", usage);
}

function validateInitFromCorr(wire: JsonObject, usage: string): void {
  rejectFlagsForContext(
    "init --from-corr",
    wire,
    ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
    usage,
  );
}
