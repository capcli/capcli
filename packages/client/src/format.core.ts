import {
  type CapsResult,
  type DriftEntry,
  FROZEN_LIMITS,
  type FixtureDryRunResult,
  type SimulateTurnResult,
  type VerbResult,
  type VerifyPresentation,
  objectEntries,
} from "@capcli/protocol";
import {
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
} from "./format-inspect.core.js";
import { formatEntriesTree, formatLine, formatTreeLines, joinWithNext, truncateToWidth } from "./format-line.core.js";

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

function formatCapsServerLine(server: CapsResult["servers"][number], w: (s: string) => number): string {
  const exitTag = server.status === "down" && server.last_exit_code !== undefined ? `  last_exit_code ${server.last_exit_code}` : "";
  const healthTag = server.health_error !== undefined && server.health_error.length > 0 ? `  health_error ${server.health_error}` : "";
  return formatLine(
    `  ${server.id}  ${server.status}  lag_commit_seq ${server.lag_commit_seq}  quarantined ${server.quarantined_count}${server.degraded ? "  degraded" : ""}${exitTag}${healthTag}`,
    w,
  );
}

function formatCapsModuleLine(m: NonNullable<CapsResult["modules"]>[number], w: (s: string) => number): string {
  return formatLine(
    `  ${m.id}  cells ${m.exported_cells}/${m.cells_total} exported  quarantined ${m.quarantined}  dlq ${m.dlq}  ambiguous ${m.ambiguous}`,
    w,
  );
}

export function formatCapsResult(caps: CapsResult, w: (s: string) => number, nextCommand: string): string {
  const servers = caps.servers;
  const out: string[] = [];
  if (caps.session !== undefined) out.push(formatLine(`session: ${caps.session}`, w));
  if (caps.module_filter !== undefined) out.push(formatLine(`module: ${caps.module_filter}`, w));
  if (caps.modules !== undefined && caps.modules.length > 0) {
    out.push(formatLine(`modules (${caps.modules.length})`, w));
    for (const m of caps.modules) out.push(formatCapsModuleLine(m, w));
  }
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
    for (const server of servers) out.push(formatCapsServerLine(server, w));
  }
  for (const pa of caps.pending_applies)
    out.push(
      formatLine(
        `pending_apply ${pa.id}  ${pa.status}  ${pa.change_class}  env=${pa.env}  by=${pa.proposed_by}  bundle=${pa.bundle_sha256.slice(0, 12)}`,
        w,
      ),
    );
  return joinWithNext(out, w, nextCommand);
}

export function formatDrift(entries: readonly DriftEntry[], w: (s: string) => number, nextCommand: string): string {
  const lines =
    entries.length === 0
      ? [formatLine("drift: none", w)]
      : entries.map((e) => formatLine(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w));
  return joinWithNext(lines, w, nextCommand);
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
  return joinWithNext(out, w, nextCommand);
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
  return joinWithNext(out, w, nextCommand);
}

export const formatSurfaceResult = (result: VerbResult, isTty: boolean, w: (s: string) => number): string => {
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
