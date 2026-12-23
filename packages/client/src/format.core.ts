import {
  type CapsResult,
  type DriftEntry,
  FROZEN_LIMITS,
  type FixtureDryRunResult,
  type SimulateTurnResult,
  type VerifyPresentation,
  objectEntries,
} from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import type { FramePayload } from "@dyffr/contracts";
import {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "./format-inspect.core.js";
import { formatEntriesTreeCore, formatLineCore, formatTreeLinesCore, truncateToWidthCore } from "./format-line.core.js";

export function formatControlResult(
  result: VerbResult<FramePayload> | VerbResult,
  isTty: boolean,
  measureWidth: (text: string) => number,
): string {
  const body = formatEntriesTreeCore(result.data, isTty, measureWidth);
  const footer = truncateToWidthCore(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
  return `${body}\n${footer}`;
}

function formatCapsCellLine(c: CapsResult["cells"][number], w: (s: string) => number): string {
  const ver = c.schema_ver > 0 ? `v${c.schema_ver}` : "-";
  const statusTags = objectEntries(c.status_counts)
    .filter(([s]) => s !== "active")
    .map(([s, n]) => `${n} ${s}`)
    .join(" ");
  const sliceTag = c.in_slice === true ? " [slice]" : "";
  const retiredTag = c.retired ? " RETIRED" : "";
  return formatLineCore(
    `  ${c.id}  ${ver}  ${c.summary}  ${c.rows} rows  can_invoke ${c.can_invoke.covered}/${c.can_invoke.total}${retiredTag}${sliceTag}${statusTags.length > 0 ? `  ${statusTags}` : ""}  quarantined ${c.quarantined}  dlq ${c.dlq}`,
    w,
  );
}

export function formatCapsResult(caps: CapsResult, w: (s: string) => number, nextCommand: string): string {
  const out: string[] = [];
  if (caps.session !== undefined) out.push(formatLineCore(`session: ${caps.session}`, w));
  out.push(formatLineCore(`cells (${caps.cells_total})`, w));
  for (const c of caps.cells) out.push(formatCapsCellLine(c, w));
  if (caps.has_more) out.push(formatLineCore(`  ... ${caps.cells.length}/${caps.cells_total}`, w));
  if (caps.views.length > 0 && !caps.attention_only) out.push(formatLineCore(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
  if (caps.resources.length > 0) {
    out.push(formatLineCore(`resources (${caps.resources.length}: ${caps.resources.map((r) => r.id).join(", ")})`, w));
    for (const r of caps.resources) out.push(formatLineCore(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
  }
  for (const pa of caps.pending_applies)
    out.push(
      formatLineCore(
        `pending_apply ${pa.id}  ${pa.status}  ${pa.change_class}  env=${pa.env}  by=${pa.proposed_by}  bundle=${pa.bundle_sha256.slice(0, 12)}`,
        w,
      ),
    );
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatDrift(entries: readonly DriftEntry[], w: (s: string) => number, nextCommand: string): string {
  if (entries.length === 0) return [formatLineCore("drift: none", w), formatLineCore(`> next: ${nextCommand}`, w)].join("\n");
  return [
    ...entries.map((e) => formatLineCore(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)),
    formatLineCore(`> next: ${nextCommand}`, w),
  ].join("\n");
}

export function formatDryRun(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number, nextCommand: string): string {
  const out = [
    formatLineCore(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
    formatLineCore(`effects: [${res.effects.map((e: { readonly kind: string }) => e.kind).join(", ")}]`, w),
  ];
  if ("match" in res) {
    out.push(
      formatLineCore(
        res.match
          ? "match: true  (expect_effects)"
          : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`,
        w,
      ),
    );
  }
  if (res.would_deny.length > 0) out.push(formatLineCore(`would_deny: ${res.would_deny.join(", ")}`, w));
  if (res.logs.length > 0) out.push(formatLineCore(`logs: ${res.logs.join(" | ")}`, w));
  out.push(formatLineCore("state_modified: false", w));
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatVerify(v: VerifyPresentation, w: (s: string) => number, nextCommand: string): string {
  const out = [
    formatLineCore(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
    ...formatTreeLinesCore(
      v.stages.map((st) => `${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`),
      w,
    ),
  ];
  if (v.inferred_rights !== undefined) out.push(formatLineCore(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export const formatSurfaceResult = (result: VerbResult<FramePayload> | VerbResult, isTty: boolean, w: (s: string) => number): string => {
  const presentation = result.presentation;
  if (presentation === undefined) return formatControlResult(result, isTty, w);
  switch (presentation.kind) {
    case "caps":
      return formatCapsResult(presentation.value, w, result.nextCommand);
    case "drift":
      return formatDrift(presentation.value, w, result.nextCommand);
    case "inspect_cell":
      return formatInspectCell(presentation.value, w, result.nextCommand);
    case "inspect_turn":
      return formatInspectTurn(presentation.value, w);
    case "inspect_session":
      return formatInspectSession(presentation.value, w, result.nextCommand);
    case "inspect_corr":
      return formatInspectCorr(presentation.value, w, result.nextCommand);
    case "inspect_resource":
      return formatInspectResource(presentation.value, w, result.nextCommand);
    case "dry_run":
      return formatDryRun(presentation.value, w, result.nextCommand);
    case "verify":
      return formatVerify(presentation.value, w, result.nextCommand);
  }
};
