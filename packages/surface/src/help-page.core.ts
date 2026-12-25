import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  DiagCode,
  TOKEN_CAGE,
  createCapcliError,
  specAppliesToVerb,
  utf8Bytes,
} from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";
import type { VerbResult } from "./surface.types.js";

const byteLength = (text: string): number => utf8Bytes(text).byteLength;

/**
 * Local pure help builder from the protocol command contract. Client owns
 * argv help rendering; surface help pages derive from the same flag specs
 * without importing client or protocol help.
 */
export function buildHelpText(verb: CapcliVerb): string {
  const spec = CLI_COMMAND_SPECS.find((entry) => entry.verb === verb);
  const lines: string[] = [`capcli ${verb} — ${spec?.description ?? verb}`];
  const positionals = spec?.positionalKeys ?? [];
  if (positionals.length > 0) lines.push(`usage: capcli ${verb} ${positionals.map((key) => `<${key}>`).join(" ")} [flags]`);
  else lines.push(`usage: capcli ${verb} [flags]`);
  if ((spec?.requiredWireKeys.length ?? 0) > 0) lines.push(`required: ${(spec?.requiredWireKeys ?? []).join(", ")}`);
  lines.push("flags:");
  for (const flag of CLI_FLAG_SPECS) {
    if (!specAppliesToVerb(flag, verb)) continue;
    const value = flag.kind === "boolean" ? "" : ` <${flag.enumValues !== undefined ? flag.enumValues.join("|") : flag.kind}>`;
    lines.push(`  ${flag.cliFlag}${value} — ${flag.description}`);
  }
  return lines.join("\n");
}

export function buildPagedHelpResult(verb: CapcliVerb, sync: AxisFlags): VerbResult {
  const lines = buildHelpText(verb).trimEnd().split("\n");
  const after = sync.after ?? "0";
  if (!/^(0|[1-9]\d*)$/.test(after))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `sync.after for help must be a line offset (0..${lines.length}); got ${JSON.stringify(after)}`,
      culprit: "caller",
    });
  const offset = Number(after);
  if (offset > lines.length)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `sync.after for help must be a line offset (0..${lines.length}); got ${offset}`,
      culprit: "caller",
    });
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
    ok: true,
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
