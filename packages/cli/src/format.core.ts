import { type CellConcurrency, type CellLifecycle, FROZEN_LIMITS, type JcsObject, type SimulateTurnResult } from "@capcli/protocol";
import type {
  CapsResult,
  DriftEntry,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCorrResult,
  InspectHandleEntry,
  InspectResourceResult,
  InspectSessionResult,
  InspectTurnResult,
  VerbResult,
  VerifyPresentation,
} from "@capcli/surface";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches the ANSI escape control char by design
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const stripAnsi = (text: string): string => text.replace(ANSI_RE, "");
const graphemes = (text: string): readonly string[] => [...GRAPHEME_SEG.segment(stripAnsi(text))].map((s) => s.segment);

function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
  const clean = stripAnsi(text);
  if (measureWidth(clean) <= maxCols) return text;
  const units = graphemes(clean);
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measureWidth(`${units.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
    else hi = mid - 1;
  }
  return `${units.slice(0, lo).join("")}...`;
}

function formatTreeLines(items: readonly string[], w: (s: string) => number): readonly string[] {
  return items.map((item, idx) => line(`${idx === items.length - 1 ? "└─" : "├─"} ${item}`, w));
}

function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
  const entries = Object.entries(data);
  // In non-TTY mode values are emitted verbatim: truncating JSON.stringify at
  // the TTY line width corrupts tokens, SHAs, UUIDs and ids that scripts parse.
  const val = (v: JcsObject[string]): string => JSON.stringify(v);
  if (!isTty) return entries.map(([k, v]) => `${k}=${val(v)}`).join(" ");
  const valTty = (v: JcsObject[string], budget: number): string => truncateToWidth(JSON.stringify(v), budget, measureWidth);
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return formatTreeLines(
    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${valTty(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`),
    measureWidth,
  ).join("\n");
}

export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
  const body = formatEntriesTree(result.data, isTty, measureWidth);
  const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
  return `${body}\n${footer}`;
}

const line = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);

export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number, nextCommand: string): string {
  const out: string[] = [];
  if (caps.session !== undefined) out.push(line(`session: ${caps.session}`, w));
  out.push(line(`cells (${caps.cells.length})`, w));
  for (const c of caps.cells) {
    const ver = c.schema_ver > 0 ? `v${c.schema_ver}` : "-";
    const statusTags = Object.entries(c.status_counts)
      .filter(([s]) => s !== "active")
      .map(([s, n]) => `${n} ${s}`)
      .join(" ");
    const sliceTag = c.in_slice === true ? " [slice]" : "";
    const retiredTag = c.retired ? " RETIRED" : "";
    out.push(
      line(
        `  ${c.id}  ${ver}  ${c.summary}  ${c.rows} rows  can_invoke ${c.can_invoke.covered}/${c.can_invoke.total}${retiredTag}${sliceTag}${statusTags.length > 0 ? `  ${statusTags}` : ""}  quarantined ${c.quarantined}  dlq ${c.dlq}`,
        w,
      ),
    );
  }
  if (caps.views.length > 0 && !caps.attention_only) out.push(line(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
  if (caps.resources.length > 0) {
    out.push(line(`resources (${caps.resources.length}: ${caps.resources.map((r) => r.id).join(", ")})`, w));
    for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
  }
  if (caps.pending_applies.length > 0) out.push(line(`pending_applies ${caps.pending_applies.length}`, w));
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

function formatInspectHandleLine(h: InspectHandleEntry, transitionsApplicable: boolean, w: (s: string) => number): string {
  const tr = transitionsApplicable ? h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none" : "-";
  const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
  const cleanTag = h.require_clean ? "" : " [taint any]";
  return line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w);
}

const formatConcurrency = (c: CellConcurrency): string => (c.mode === "partitioned" ? `partitioned:${c.partition_by}` : c.mode);
const formatLifecycle = (l: CellLifecycle): string => (l.mode === "ephemeral" ? `ephemeral:${l.ttl_ms}ms` : l.mode);

export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number, nextCommand: string): string {
  const out: string[] = [
    line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
    line(
      `${formatConcurrency(cell.concurrency)}, ${formatLifecycle(cell.lifecycle)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
      w,
    ),
  ];
  if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
  out.push(line("handles:  declared / observed", w));
  for (const h of cell.handles) out.push(formatInspectHandleLine(h, cell.transitions_applicable, w));
  if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
  if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
  out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
  // remedy and next_command render exactly once, on a single line.
  return [
    line(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
    line(`signal:  ${turn.target}  (${turn.signal_id})`, w),
    line(`permit:  ${turn.permit_id}  scope=${turn.scope_key}  budget_spent=${turn.budget_spent}`, w),
    ...(turn.required_right !== undefined ? [line(`  required: ${turn.required_right}`, w)] : []),
    ...(turn.held_rights !== undefined ? [line(`  held:     ${turn.held_rights.length > 0 ? turn.held_rights.join(",") : "—"}`, w)] : []),
    ...(turn.pre_state_json !== null ? [line(`pre_state: ${turn.pre_state_json}`, w)] : []),
    ...(turn.state_diff_json !== null ? [line(`state_diff: ${turn.state_diff_json}`, w)] : []),
    line(`remedy:  ${turn.remedy}${turn.next_command.length > 0 ? `  →  ${turn.next_command}` : ""}`, w),
  ].join("\n");
}

export function formatInspectSessionCore(res: InspectSessionResult, w: (s: string) => number, nextCommand: string): string {
  const summary = Object.entries(res.outcomes)
    .map(([k, v]) => `${k} ${v}`)
    .join("  ");
  const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
  if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
  if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number, nextCommand: string): string {
  const out = [
    line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w),
    ...formatTreeLines(
      corr.turns.map((t) => `${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`),
      w,
    ),
  ];
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectResourceCore(res: InspectResourceResult, w: (s: string) => number, nextCommand: string): string {
  return [
    line(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
    line(`ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}`, w),
    line(`> next: ${nextCommand}`, w),
  ].join("\n");
}

export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number, nextCommand: string): string {
  if (entries.length === 0) return [line("drift: none", w), line(`> next: ${nextCommand}`, w)].join("\n");
  return [...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)), line(`> next: ${nextCommand}`, w)].join("\n");
}

export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number, nextCommand: string): string {
  const out = [
    line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
    line(`effects: [${res.effects.map((e) => e.kind).join(", ")}]`, w),
  ];
  if ("match" in res) {
    out.push(
      line(
        res.match
          ? "match: true  (expect_effects)"
          : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`,
        w,
      ),
    );
  }
  if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
  if (res.logs.length > 0) out.push(line(`logs: ${res.logs.join(" | ")}`, w));
  out.push(line("state_modified: false", w));
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number, nextCommand: string): string {
  const out = [
    line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
    ...formatTreeLines(
      v.stages.map((st) => `${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`),
      w,
    ),
  ];
  if (v.inferred_rights !== undefined) out.push(line(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
  out.push(line(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export const formatSurfaceResultCore = (result: VerbResult, isTty: boolean, w: (s: string) => number): string => {
  const presentation = result.presentation;
  // Exhaustive switch on the presentation kind narrows `value` without casts.
  switch (presentation?.kind) {
    case undefined:
      return formatControlResultCore(result, isTty, w);
    case "caps":
      return formatCapsResultCore(presentation.value, w, result.nextCommand);
    case "drift":
      return formatDriftCore(presentation.value, w, result.nextCommand);
    case "inspect_cell":
      return formatInspectCellCore(presentation.value, w, result.nextCommand);
    case "inspect_turn":
      return formatInspectTurnCore(presentation.value, w);
    case "inspect_session":
      return formatInspectSessionCore(presentation.value, w, result.nextCommand);
    case "inspect_corr":
      return formatInspectCorrCore(presentation.value, w, result.nextCommand);
    case "inspect_resource":
      return formatInspectResourceCore(presentation.value, w, result.nextCommand);
    case "dry_run":
      return formatDryRunCore(presentation.value, w, result.nextCommand);
    case "verify":
      return formatVerifyCore(presentation.value, w, result.nextCommand);
  }
};
