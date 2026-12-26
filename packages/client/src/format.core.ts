import {
  type CapsResult,
  type DriftEntry,
  FROZEN_LIMITS,
  type FixtureDryRunResult,
  type ServerHealth,
  type SimulateTurnResult,
  type VerifyPresentation,
  isJcsObject,
  objectEntries,
  unknownArrayOf,
} from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "./format-inspect.core.js";
import { formatEntriesTree, formatLine, formatTreeLines, truncateToWidth } from "./format-line.core.js";

export function formatControlResult(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
  const body = formatEntriesTree(result.data, isTty, measureWidth);
  const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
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
  return formatLine(
    `  ${c.id}  ${ver}  ${c.summary}  ${c.rows} rows  can_invoke ${c.can_invoke.covered}/${c.can_invoke.total}${retiredTag}${sliceTag}${statusTags.length > 0 ? `  ${statusTags}` : ""}  quarantined ${c.quarantined}  dlq ${c.dlq}`,
    w,
  );
}

type CapsServerLine = {
  readonly [K in "id" | "status" | "lag_commit_seq" | "quarantined_count" | "degraded"]-?: NonNullable<ServerHealth[K]>;
};

export function formatCapsResult(
  caps: CapsResult,
  w: (s: string) => number,
  nextCommand: string,
  servers: readonly CapsServerLine[] = [],
): string {
  const out: string[] = [];
  if (caps.session !== undefined) out.push(formatLine(`session: ${caps.session}`, w));
  out.push(formatLine(`cells (${caps.cells_total})`, w));
  for (const c of caps.cells) out.push(formatCapsCellLine(c, w));
  if (caps.has_more) out.push(formatLine(`  ... ${caps.cells.length}/${caps.cells_total}`, w));
  if (caps.views.length > 0 && !caps.attention_only) out.push(formatLine(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
  if (caps.resources.length > 0) {
    out.push(formatLine(`resources (${caps.resources.length}: ${caps.resources.map((r) => r.id).join(", ")})`, w));
    for (const r of caps.resources) out.push(formatLine(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
  }
  if (servers.length > 0) {
    out.push(formatLine(`servers (${servers.length})`, w));
    for (const server of servers)
      out.push(
        formatLine(
          `  ${server.id}  ${server.status}  lag_commit_seq ${server.lag_commit_seq}  quarantined ${server.quarantined_count}${server.degraded ? "  degraded" : ""}`,
          w,
        ),
      );
  }
  for (const pa of caps.pending_applies)
    out.push(
      formatLine(
        `pending_apply ${pa.id}  ${pa.status}  ${pa.change_class}  env=${pa.env}  by=${pa.proposed_by}  bundle=${pa.bundle_sha256.slice(0, 12)}`,
        w,
      ),
    );
  out.push(formatLine(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatDrift(entries: readonly DriftEntry[], w: (s: string) => number, nextCommand: string): string {
  if (entries.length === 0) return [formatLine("drift: none", w), formatLine(`> next: ${nextCommand}`, w)].join("\n");
  return [
    ...entries.map((e) => formatLine(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)),
    formatLine(`> next: ${nextCommand}`, w),
  ].join("\n");
}

export function formatDryRun(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number, nextCommand: string): string {
  const out = [
    formatLine(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
    formatLine(`effects: [${res.effects.map((e: { readonly kind: string }) => e.kind).join(", ")}]`, w),
  ];
  if ("match" in res) {
    out.push(
      formatLine(
        res.match
          ? "match: true  (expect_effects)"
          : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`,
        w,
      ),
    );
  }
  if (res.would_deny.length > 0) out.push(formatLine(`would_deny: ${res.would_deny.join(", ")}`, w));
  if (res.logs.length > 0) out.push(formatLine(`logs: ${res.logs.join(" | ")}`, w));
  out.push(formatLine("state_modified: false", w));
  out.push(formatLine(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatVerify(v: VerifyPresentation, w: (s: string) => number, nextCommand: string): string {
  const out = [
    formatLine(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
    ...formatTreeLines(
      v.stages.map((st) => `${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`),
      w,
    ),
  ];
  if (v.inferred_rights !== undefined) out.push(formatLine(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
  out.push(formatLine(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

function capsServersOf(data: VerbResult["data"]): readonly CapsServerLine[] {
  const raw = unknownArrayOf(data["servers"]);
  const out: CapsServerLine[] = [];
  for (const entry of raw) {
    if (!isJcsObject(entry)) continue;
    const id: unknown = entry["id"];
    const status: unknown = entry["status"];
    if (typeof id !== "string" || (status !== "up" && status !== "down" && status !== "degraded" && status !== "rebuilding")) continue;
    out.push({
      id,
      status,
      lag_commit_seq: typeof entry["lag_commit_seq"] === "number" ? entry["lag_commit_seq"] : 0,
      quarantined_count: typeof entry["quarantined_count"] === "number" ? entry["quarantined_count"] : 0,
      degraded: entry["degraded"] === true,
    });
  }
  return out;
}

export const formatSurfaceResult = (result: VerbResult, isTty: boolean, w: (s: string) => number): string => {
  const presentation = result.presentation;
  if (presentation === undefined) return formatControlResult(result, isTty, w);
  switch (presentation.kind) {
    case "caps":
      return formatCapsResult(presentation.value, w, result.nextCommand, capsServersOf(result.data));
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
