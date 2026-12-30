import type { VerbResult } from "@capcli/protocol";
import { type CapcliVerb, pageHelpTextCore, renderHelpTextCore } from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";

export function buildHelpText(verb: CapcliVerb): string {
  return renderHelpTextCore({ verb });
}

export function buildPagedHelpResult(verb: CapcliVerb, sync: AxisFlags): VerbResult {
  const page = pageHelpTextCore(buildHelpText(verb), sync.after, sync.budget);
  const help = page.text.slice(0, page.text.lastIndexOf("\n"));
  return {
    ok: true,
    verb,
    stateModified: false,
    data: { verb, help_offset: page.offset, help_next_offset: page.nextOffset, help_total_lines: page.totalLines },
    syncFrame: {
      kind: "snapshot",
      token: null,
      text: page.text,
      json: JSON.stringify({
        verb,
        help,
        help_offset: page.offset,
        help_next_offset: page.nextOffset,
        help_total_lines: page.totalLines,
      }),
    },
    nextCommand: `capcli ${verb} --help`,
  };
}
