import { type CapcliVerb, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";
import { buildCliHelpTextCore } from "./help.core.js";
import type { VerbResult } from "./surface.types.js";

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

export function buildPagedHelpResultCore(verb: CapcliVerb, sync: AxisFlags): VerbResult {
  const lines = buildCliHelpTextCore(verb).trimEnd().split("\n");
  const after = sync.after ?? "0";
  if (!/^(0|[1-9]\d*)$/.test(after))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `sync.after for help must be a line offset (0..${lines.length}); got ${JSON.stringify(after)}`,
      "caller",
    );
  const offset = Number(after);
  if (offset > lines.length)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `sync.after for help must be a line offset (0..${lines.length}); got ${offset}`,
      "caller",
    );
  const budgetBytes = Math.min((sync.budget ?? TOKEN_CAGE.L3_LEAF_TOKENS) * 4, TOKEN_CAGE.L3_LEAF_BYTES);
  const page: string[] = [];
  let used = 0;
  for (let idx = offset; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const cost = byteLength(line) + 1;
    if (page.length > 0 && used + cost > budgetBytes - 96) break;
    page.push(line);
    used += cost;
  }
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < lines.length;
  const footer = hasMore
    ? `[help lines ${offset}-${nextOffset} of ${lines.length}; next page: sync.after=${nextOffset}]`
    : `[help lines ${offset}-${nextOffset} of ${lines.length}; end]`;
  const help = page.join("\n");
  return {
    verb,
    stateModified: false,
    data: { verb, help_offset: offset, help_next_offset: hasMore ? nextOffset : null, help_total_lines: lines.length },
    syncFrame: {
      kind: "snapshot",
      token: null,
      text: `${help}\n${footer}`,
      json: JSON.stringify({
        verb,
        help,
        help_offset: offset,
        help_next_offset: hasMore ? nextOffset : null,
        help_total_lines: lines.length,
      }),
    },
    nextCommand: `capcli ${verb} --help`,
  };
}
