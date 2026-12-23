import {
  assertNoExtraPositionalCore,
  contractErrorCore,
  flagNameForWireKeyCore,
  hasWireKeyCore,
  rejectFlagsForContextCore,
  requireArgCore,
  usageErrorCore,
} from "./commands.core.js";
import { suggestionSuffix } from "./primitives.core.js";
import type { JcsObject } from "./wire.types.js";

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
    if (toKindCount > 0) throw contractErrorCore("scaffold kind flags require init scaffold --from-corr", INIT_USAGE);
    return;
  }
  if (hasWireKeyCore(wire, "from_corr")) {
    rejectFlagsForContextCore(
      "init --from-corr",
      wire,
      ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
      INIT_USAGE,
    );
    return;
  }
  rejectFlagsForContextCore("init", wire, ["openapi", "ops", "fetch"], INIT_USAGE);
  if (toKindCount > 0) throw contractErrorCore("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitScaffold(positional: readonly string[], wire: JcsObject, toKindCount: number): void {
  assertNoExtraPositionalCore("init", positional, 3, INIT_USAGE);
  const kindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
  if (kindPos && positional[2] !== undefined && hasWireKeyCore(wire, "from_corr"))
    throw contractErrorCore("init scaffold --from-corr takes no kind/name positional", INIT_USAGE);
  if (!kindPos && positional[2] !== undefined)
    throw contractErrorCore(`unexpected positional argument ${JSON.stringify(positional[2])} for init scaffold`, INIT_USAGE);
  rejectFlagsForContextCore(
    "init scaffold",
    wire,
    ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "openapi", "ops", "fetch"],
    INIT_USAGE,
  );
  if (toKindCount > 0 && !hasWireKeyCore(wire, "from_corr")) throw contractErrorCore("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitResource(positional: readonly string[], wire: JcsObject, toKindCount: number, lenient: boolean): void {
  assertNoExtraPositionalCore("init", positional, 2, INIT_USAGE);
  requireArgCore("init resource", positional[1], "<id>", "capcli init resource <id> --openapi <file|url>", lenient);
  if (!hasWireKeyCore(wire, "openapi") && !lenient)
    throw usageErrorCore("missing --openapi <file|url> for init resource", "capcli init resource <id> --openapi <file|url>");
  rejectFlagsForContextCore("init resource", wire, ["seed", "mirror", "rpc_addr", "slice", "refresh_surface", "from_corr"], INIT_USAGE);
  if (toKindCount > 0) throw contractErrorCore("scaffold kind flags require --from-corr", INIT_USAGE);
}

function validateInitWorktree(positional: readonly string[], wire: JcsObject, toKindCount: number): void {
  assertNoExtraPositionalCore("init", positional, positional[0] === "worktree" ? 1 : 0, INIT_USAGE);
  rejectFlagsForContextCore(
    "init worktree",
    wire,
    ["seed", "mirror", "rpc_addr", "refresh_surface", "from_corr", "openapi", "ops", "fetch"],
    INIT_USAGE,
  );
  if (toKindCount > 0) throw contractErrorCore("scaffold kind flags require --from-corr", INIT_USAGE);
}

export function validateInitCore(positional: readonly string[], wire: JcsObject, lenient: boolean): void {
  const toKinds = ["to_cell", "to_scenario", "to_fixture", "to_mock"].filter((key) => hasWireKeyCore(wire, key));
  if (toKinds.length > 1)
    throw contractErrorCore(`supply only one scaffold kind flag, got ${toKinds.map(flagNameForWireKeyCore).join(", ")}`, INIT_USAGE);
  const head = positional[0];
  if (head !== undefined && !INIT_HEADS.includes(head))
    throw contractErrorCore(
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
