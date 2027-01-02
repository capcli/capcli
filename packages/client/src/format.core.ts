import {
  type CapsResult,
  type CellConcurrency,
  type DriftEntry,
  FROZEN_LIMITS,
  type FixtureDryRunResult,
  type InspectCellResult,
  type InspectCorrResult,
  type InspectHandleEntry,
  type InspectResourceResult,
  type InspectSessionResult,
  type InspectTurnResult,
  type JcsObject,
  type SimulateTurnResult,
  type VerbResult,
  type VerifyPresentation,
  objectEntries,
} from "@capcli/protocol";

type Width = (text: string) => number;

const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const stripAnsi = (text: string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      i += 2;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
};

export function truncateToWidth(text: string, maxCols: number, measureWidth: Width): string {
  const clean = stripAnsi(text);
  if (measureWidth(clean) <= maxCols) return text;
  const units = [...GRAPHEME_SEG.segment(clean)].map((s) => s.segment);
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measureWidth(`${units.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
    else hi = mid - 1;
  }
  return `${units.slice(0, lo).join("")}...`;
}

const line = (text: string, w: Width): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);
const joinNext = (lines: readonly string[], w: Width, next_command: string): string =>
  [...lines, line(`> next: ${next_command}`, w)].join("\n");

export function formatTreeLines(items: readonly string[], w: Width): readonly string[] {
  return items.map((item, idx) => line(`${idx === items.length - 1 ? "└─" : "├─"} ${item}`, w));
}

export function formatEntriesTree(data: JcsObject, is_tty: boolean, measureWidth: Width): string {
  const entries = objectEntries(data);
  if (!is_tty) return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return formatTreeLines(
    entries.map(
      ([k, v]) =>
        `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${truncateToWidth(JSON.stringify(v), FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth)}`,
    ),
    measureWidth,
  ).join("\n");
}

const formatCell = (value: JcsObject[string] | undefined): string => {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return JSON.stringify(value);
};

export function formatEntitiesTable(entities: readonly JcsObject[], columns?: readonly string[], terminalWidth?: number): string {
  if (entities.length === 0) return "(empty)";
  const cols: string[] = columns !== undefined && columns.length > 0 ? [...columns] : [];
  if (cols.length === 0) {
    for (const entity of entities) for (const key of Object.keys(entity)) if (!cols.includes(key)) cols.push(key);
  }
  const maxColWidth = Math.max(12, Math.floor(((terminalWidth ?? 100) - cols.length * 2) / cols.length));
  const truncate = (text: string): string => (text.length > maxColWidth ? `${text.slice(0, maxColWidth - 1)}…` : text);
  const widths = cols.map((col) => entities.reduce((maxW, entity) => Math.max(maxW, truncate(formatCell(entity[col])).length), col.length));
  const header = `\u001b[1;36m ${cols.map((col, idx) => col.toUpperCase().padEnd(widths[idx] ?? col.length)).join("  ")}\u001b[0m`;
  const rows = entities.map(
    (entity) => ` ${cols.map((col, idx) => truncate(formatCell(entity[col])).padEnd(widths[idx] ?? col.length)).join("  ")}`,
  );
  return [header, ...rows].join("\n");
}

export function formatControlResult(result: VerbResult, is_tty: boolean, measureWidth: Width): string {
  const footer = truncateToWidth(`> next: ${result.next_command}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
  return `${formatEntriesTree(result.data, is_tty, measureWidth)}\n${footer}`;
}

export function formatCapsResult(caps: CapsResult, w: Width, next_command: string): string {
  const out: string[] = [];
  if (caps.session !== undefined) out.push(line(`session: ${caps.session}`, w));
  if (caps.module_filter !== undefined) out.push(line(`module: ${caps.module_filter}`, w));
  if (caps.modules !== undefined && caps.modules.length > 0) {
    out.push(line(`modules (${caps.modules.length})`, w));
    for (const m of caps.modules)
      out.push(
        line(
          `  ${m.id}  cells ${m.exported_cells}/${m.cells_total} exported  quarantined ${m.quarantined}  dlq ${m.dlq}  ambiguous ${m.ambiguous}`,
          w,
        ),
      );
  }
  out.push(line(`cells (${caps.cells_total})`, w));
  for (const c of caps.cells) {
    const statusTags = objectEntries(c.status_counts)
      .filter(([s]) => s !== "active")
      .map(([s, n]) => `${n} ${s}`)
      .join(" ");
    out.push(
      line(
        `  ${c.id}  ${c.schema_ver > 0 ? `v${c.schema_ver}` : "-"}  ${c.summary}  ${c.rows} rows  can_invoke ${c.can_invoke.covered}/${c.can_invoke.total}${c.retired ? " RETIRED" : ""}${c.in_slice === true ? " [slice]" : ""}${statusTags.length > 0 ? `  ${statusTags}` : ""}  quarantined ${c.quarantined}  dlq ${c.dlq}`,
        w,
      ),
    );
  }
  if (caps.has_more) out.push(line(`  ... ${caps.cells.length}/${caps.cells_total}`, w));
  if (caps.views.length > 0 && !caps.attention_only) out.push(line(`views (${caps.views.length}: ${caps.views.join(", ")})`, w));
  if (caps.resources.length > 0) {
    out.push(line(`resources (${caps.resources.length}: ${caps.resources.map((r) => r.id).join(", ")})`, w));
    for (const r of caps.resources) out.push(line(`  ${r.id}  ops ${r.ops_count}  ambiguous ${r.ambiguous}`, w));
  }
  if (caps.servers.length > 0) {
    out.push(line(`servers (${caps.servers.length})`, w));
    for (const server of caps.servers) {
      const exitTag = server.status === "down" && server.last_exit_code !== undefined ? `  last_exit_code ${server.last_exit_code}` : "";
      const healthTag = server.health_error !== undefined && server.health_error.length > 0 ? `  health_error ${server.health_error}` : "";
      out.push(
        line(
          `  ${server.id}  ${server.status}  lag_commit_seq ${server.lag_commit_seq}  quarantined ${server.quarantined_count}${server.degraded ? "  degraded" : ""}${exitTag}${healthTag}`,
          w,
        ),
      );
    }
  }
  for (const pa of caps.pending_applies)
    out.push(
      line(
        `pending_apply ${pa.id}  ${pa.status}  ${pa.change_class}  env=${pa.env}  by=${pa.proposed_by}  bundle=${pa.bundle_sha256.slice(0, 12)}`,
        w,
      ),
    );
  return joinNext(out, w, next_command);
}

export function formatDrift(entries: readonly DriftEntry[], w: Width, next_command: string): string {
  const lines =
    entries.length === 0 ? [line("drift: none", w)] : entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w));
  return joinNext(lines, w, next_command);
}

export function formatDryRun(res: SimulateTurnResult | FixtureDryRunResult, w: Width, next_command: string): string {
  const out = [
    line(`pre-state: ${res.pre_status ?? "none"} (${res.pre_state_source}) → next: ${res.next_status ?? "unchanged"}`, w),
    line(`effects: [${res.effects.map((e: { readonly kind: string }) => e.kind).join(", ")}]`, w),
  ];
  if ("match" in res)
    out.push(
      line(
        res.match
          ? "match: true  (expect_effects)"
          : `drift: expected [${res.drift.expected.join(", ")}] got [${res.drift.got.join(", ")}]`,
        w,
      ),
    );
  if (res.would_deny.length > 0) out.push(line(`would_deny: ${res.would_deny.join(", ")}`, w));
  if (res.logs.length > 0) out.push(line(`logs: ${res.logs.join(" | ")}`, w));
  out.push(line("state_modified: false", w));
  return joinNext(out, w, next_command);
}

export function formatVerify(v: VerifyPresentation, w: Width, next_command: string): string {
  const out = [
    line(`verify  bundle=${v.bundle_sha256.slice(0, 12)}`, w),
    ...formatTreeLines(
      v.stages.map((st) => `${st.stage}  ${st.ok ? "ok" : "fail"}  (${st.duration_ms}ms)`),
      w,
    ),
  ];
  if (v.inferred_rights !== undefined) out.push(line(`inferred_rights: ${JSON.stringify(v.inferred_rights)}`, w));
  return joinNext(out, w, next_command);
}

const handleLine = (h: InspectHandleEntry, transitionsApplicable: boolean, w: Width): string => {
  const tr = transitionsApplicable ? h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none" : "-";
  return line(
    `  ${h.msg}  ${tr}  ${h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`}${h.require_clean ? "" : " [taint any]"}`,
    w,
  );
};

const concurrencyText = (c: CellConcurrency): string => (c.mode === "partitioned" ? `partitioned:${c.partition_by}` : c.mode);

export function formatInspectCell(cell: InspectCellResult, w: Width, next_command: string): string {
  const out: string[] = [
    line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
    line(
      `${concurrencyText(cell.concurrency)}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})  rights: ${cell.rights.join(", ") || "none"}`,
      w,
    ),
  ];
  if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
  out.push(line("handles:  declared / observed", w));
  for (const h of cell.handles) out.push(handleLine(h, cell.transitions_applicable, w));
  if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
  out.push(
    line(
      `indexes: ${cell.indexes.map((i) => (typeof i === "string" ? i : i.join("+"))).join(", ") || "none"}  refs: ${cell.refs.map((r) => `${r.path}->${r.target_cell}`).join(", ") || "none"}  prefetch: ${
        objectEntries(cell.prefetch ?? {})
          .map(([k, v]) => `${k}=${v.view_id}`)
          .join(", ") || "none"
      }`,
      w,
    ),
  );
  out.push(
    line(
      `coverage: covered=[${cell.coverage.covered.join(", ")}] missing=[${cell.coverage.missing.map((m) => `${m.msg}:${m.missing_right}`).join(", ")}]  observed: ${cell.observed_transitions.map((o) => `${o.msg} ${o.from_status ?? "none"}->${o.to_status}[${o.count}]`).join(" ") || "none"}`,
      w,
    ),
  );
  if (cell.fixtures.length > 0)
    out.push(
      line(
        `fixtures (invocable): ${cell.fixtures.map((f) => `${f.name}${f.golden ? " (golden)" : ""} expect=[${f.expect_effects.map((e) => e.kind).join(",")}]`).join(", ")}`,
        w,
      ),
    );
  out.push(
    line(
      `health: ${cell.live.cell_type} rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq} status=${
        objectEntries(cell.live.status_counts)
          .map(([k, v]) => `${k}:${v}`)
          .join(",") || "none"
      }`,
      w,
    ),
  );
  return joinNext(out, w, next_command);
}

export function formatInspectTurn(turn: InspectTurnResult, w: Width): string {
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

export function formatInspectSession(res: InspectSessionResult, w: Width, next_command: string): string {
  const summary = objectEntries(res.outcomes)
    .map(([k, v]) => `${k} ${v}`)
    .join("  ");
  const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
  if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
  if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
  return joinNext(out, w, next_command);
}

export function formatInspectCorr(corr: InspectCorrResult, w: Width, next_command: string): string {
  const out = [
    line(`corr ${corr.corr_id} (${corr.turns.length} turns, ${corr.signals.length} signals, ${corr.pending_signals.length} pending)`, w),
    ...corr.signals.map((sg) => line(`  signal ${sg.signal_id}  ${sg.target}  ${sg.status}  attempts=${sg.attempts}`, w)),
    ...formatTreeLines(
      corr.turns.map((t) => `${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`),
      w,
    ),
  ];
  return joinNext(out, w, next_command);
}

export function formatInspectResource(res: InspectResourceResult, w: Width, next_command: string): string {
  return joinNext(
    [
      line(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
      line(
        `ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}  openapi_lock=${res.static.openapi_lock_sha ?? "none"}  vault_refs=${res.static.vault_refs.join(",") || "none"}`,
        w,
      ),
    ],
    w,
    next_command,
  );
}

export function formatSurfaceResult(result: VerbResult, is_tty: boolean, w: Width): string {
  const presentation = result.presentation;
  if (presentation === undefined) return formatControlResult(result, is_tty, w);
  switch (presentation.kind) {
    case "caps":
      return formatCapsResult(presentation.value, w, result.next_command);
    case "drift":
      return formatDrift(presentation.value, w, result.next_command);
    case "inspect_cell":
      return formatInspectCell(presentation.value, w, result.next_command);
    case "inspect_turn":
      return formatInspectTurn(presentation.value, w);
    case "inspect_session":
      return formatInspectSession(presentation.value, w, result.next_command);
    case "inspect_corr":
      return formatInspectCorr(presentation.value, w, result.next_command);
    case "inspect_resource":
      return formatInspectResource(presentation.value, w, result.next_command);
    case "dry_run":
      return formatDryRun(presentation.value, w, result.next_command);
    case "verify":
      return formatVerify(presentation.value, w, result.next_command);
  }
}
