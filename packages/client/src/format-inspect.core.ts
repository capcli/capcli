import { objectEntries } from "@capcli/protocol";
import type {
  CellConcurrency,
  InspectCellResult,
  InspectCorrResult,
  InspectHandleEntry,
  InspectResourceResult,
  InspectSessionResult,
  InspectTurnResult,
} from "@capcli/protocol";
import { formatLineCore, formatTreeLinesCore } from "./format-line.core.js";

function formatInspectHandleLine(h: InspectHandleEntry, transitionsApplicable: boolean, w: (s: string) => number): string {
  const tr = transitionsApplicable ? h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none" : "-";
  const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
  const cleanTag = h.require_clean ? "" : " [taint any]";
  return formatLineCore(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w);
}

const formatConcurrency = (c: CellConcurrency): string => (c.mode === "partitioned" ? `partitioned:${c.partition_by}` : c.mode);

export function formatInspectCell(cell: InspectCellResult, w: (s: string) => number, nextCommand: string): string {
  const out: string[] = [
    formatLineCore(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
    formatLineCore(
      `${formatConcurrency(cell.concurrency)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})  rights: ${cell.rights.join(", ") || "none"}`,
      w,
    ),
  ];
  if (!cell.transitions_applicable) out.push(formatLineCore("transitions: not applicable", w));
  out.push(formatLineCore("handles:  declared / observed", w));
  for (const h of cell.handles) out.push(formatInspectHandleLine(h, cell.transitions_applicable, w));
  if (cell.subscribes.length > 0) out.push(formatLineCore(`subscribes: ${cell.subscribes.join(", ")}`, w));
  out.push(
    formatLineCore(
      `indexes: ${cell.indexes.map((i) => (typeof i === "string" ? i : i.join("+"))).join(", ") || "none"}  refs: ${cell.refs.map((r) => `${r.path}->${r.target_cell}`).join(", ") || "none"}  prefetch: ${
        objectEntries(cell.prefetch ?? {})
          .map(([k, v]) => `${k}=${v.view_id}`)
          .join(", ") || "none"
      }`,
      w,
    ),
  );
  out.push(
    formatLineCore(
      `coverage: covered=[${cell.coverage.covered.join(", ")}] missing=[${cell.coverage.missing.map((m) => `${m.msg}:${m.missing_right}`).join(", ")}]  observed: ${cell.observed_transitions.map((o) => `${o.msg} ${o.from_status ?? "none"}->${o.to_status}[${o.count}]`).join(" ") || "none"}`,
      w,
    ),
  );
  if (cell.fixtures.length > 0)
    out.push(
      formatLineCore(
        `fixtures (invocable): ${cell.fixtures.map((f) => `${f.name}${f.golden ? " (golden)" : ""} expect=[${f.expect_effects.map((e) => e.kind).join(",")}]`).join(", ")}`,
        w,
      ),
    );
  out.push(
    formatLineCore(
      `health: ${cell.live.cell_type} rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq} status=${
        objectEntries(cell.live.status_counts)
          .map(([k, v]) => `${k}:${v}`)
          .join(",") || "none"
      }`,
      w,
    ),
  );
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectTurn(turn: InspectTurnResult, w: (s: string) => number): string {
  return [
    formatLineCore(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
    formatLineCore(`signal:  ${turn.target}  (${turn.signal_id})`, w),
    formatLineCore(`permit:  ${turn.permit_id}  scope=${turn.scope_key}  budget_spent=${turn.budget_spent}`, w),
    ...(turn.required_right !== undefined ? [formatLineCore(`  required: ${turn.required_right}`, w)] : []),
    ...(turn.held_rights !== undefined
      ? [formatLineCore(`  held:     ${turn.held_rights.length > 0 ? turn.held_rights.join(",") : "—"}`, w)]
      : []),
    ...(turn.pre_state_json !== null ? [formatLineCore(`pre_state: ${turn.pre_state_json}`, w)] : []),
    ...(turn.state_diff_json !== null ? [formatLineCore(`state_diff: ${turn.state_diff_json}`, w)] : []),
    formatLineCore(`remedy:  ${turn.remedy}${turn.next_command.length > 0 ? `  →  ${turn.next_command}` : ""}`, w),
  ].join("\n");
}

export function formatInspectSession(res: InspectSessionResult, w: (s: string) => number, nextCommand: string): string {
  const summary = objectEntries(res.outcomes)
    .map(([k, v]) => `${k} ${v}`)
    .join("  ");
  const out = [formatLineCore(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
  if (res.last_error !== null)
    out.push(formatLineCore(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
  if (res.last_remedy !== null) out.push(formatLineCore(`last remedy: ${res.last_remedy}`, w));
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectCorr(corr: InspectCorrResult, w: (s: string) => number, nextCommand: string): string {
  const out = [
    formatLineCore(
      `corr ${corr.corr_id} (${corr.turns.length} turns, ${corr.signals.length} signals, ${corr.pending_signals.length} pending)`,
      w,
    ),
    ...corr.signals.map((sg) => formatLineCore(`  signal ${sg.signal_id}  ${sg.target}  ${sg.status}  attempts=${sg.attempts}`, w)),
    ...formatTreeLinesCore(
      corr.turns.map((t) => `${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`),
      w,
    ),
  ];
  out.push(formatLineCore(`> next: ${nextCommand}`, w));
  return out.join("\n");
}

export function formatInspectResource(res: InspectResourceResult, w: (s: string) => number, nextCommand: string): string {
  return [
    formatLineCore(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
    formatLineCore(
      `ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}  openapi_lock=${res.static.openapi_lock_sha ?? "none"}  vault_refs=${res.static.vault_refs.join(",") || "none"}`,
      w,
    ),
    formatLineCore(`> next: ${nextCommand}`, w),
  ].join("\n");
}
