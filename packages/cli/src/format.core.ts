import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SimulateTurnResult, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import type {
  CapsResult,
  DriftEntry,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCorrResult,
  InspectResourceResult,
  InspectSessionResult,
  InspectTurnResult,
} from "./projection.types";
import type { VerbResult } from "./surface.types";

export function utf8ByteLenCore(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  let cur: JcsValue = data;
  for (const seg of pickPath.split(".")) {
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)] ?? null;
    } else if (isJcsObject(cur)) {
      cur = cur[seg] ?? null;
    } else {
      return null;
    }
  }
  return cur;
}

function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
  if (measureWidth(text) <= maxCols) return text;
  let end = text.length;
  while (end > 3 && measureWidth(`${text.slice(0, end)}...`) > maxCols) end -= 1;
  return `${text.slice(0, end)}...`;
}

function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
  const entries = Object.entries(data);
  if (!isTty) return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
  return entries
    .map(([k, v], idx) => {
      const branch = idx === entries.length - 1 ? "└─" : "├─";
      const pad = " ".repeat(Math.max(1, maxKey - measureWidth(k) + 2));
      return truncateToWidth(`${branch} ${k}${pad}${JSON.stringify(v)}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
    })
    .join("\n");
}

export function formatControlResultCore(result: VerbResult, isTty: boolean, measureWidth: (text: string) => number): string {
  const body = formatEntriesTree(result.data, isTty, measureWidth);
  const footer = truncateToWidth(`> next: ${result.nextCommand}`, FROZEN_LIMITS.TTY_LINE_WIDTH, measureWidth);
  return `${body}\n${footer}`;
}

export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  const tokenCount = Math.ceil(utf8Bytes / 4);
  switch (kind) {
    case "status":
      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
      break;
    case "caps":
      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
      break;
    case "leaf":
      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
      break;
    case "json":
      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
        throw createCapcliError(
          "E_BUDGET_EXHAUSTED",
          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
          "engine",
          utf8Bytes,
          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
        );
      break;
  }
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
  if (bytes > byteCeil)
    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
}

const line = (text: string, w: (s: string) => number): string => truncateToWidth(text, FROZEN_LIMITS.TTY_LINE_WIDTH, w);

export function formatCapsResultCore(caps: CapsResult, w: (s: string) => number): string {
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
  const nextCmd = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  out.push(line(`> next: ${nextCmd}`, w));
  return out.join("\n");
}

export function formatInspectCellCore(cell: InspectCellResult, w: (s: string) => number): string {
  const out: string[] = [
    line(`${cell.id} v${cell.schema_ver}  ${cell.doc}`, w),
    line(
      `${cell.concurrency}, ${cell.lifecycle}  can_invoke ${cell.can_invoke.covered}/${cell.can_invoke.total}  (permit ${cell.permit_id})`,
      w,
    ),
  ];
  if (!cell.transitions_applicable) out.push(line("transitions: not applicable", w));
  else {
    out.push(line("handles:  declared / observed", w));
    for (const h of cell.handles) {
      const tr = h.transitions.map((t) => `${t.from}→${t.to}[${t.observed}]`).join(" ") || "none";
      const covTag = h.covered ? "[covered]" : `[missing: ${h.missing_right ?? "right"}]`;
      const cleanTag = h.require_clean ? "" : " [taint any]";
      out.push(line(`  ${h.msg}  ${tr}  ${covTag}${cleanTag}`, w));
    }
  }
  if (cell.subscribes.length > 0) out.push(line(`subscribes: ${cell.subscribes.join(", ")}`, w));
  if (cell.fixtures.length > 0) out.push(line(`fixtures (invocable): ${cell.fixtures.map((f) => f.name).join(", ")}`, w));
  out.push(line(`health: rows=${cell.live.rows} quarantined=${cell.live.quarantined} dlq=${cell.live.dlq}`, w));
  const nextCmd =
    cell.fixtures[0] !== undefined
      ? `capcli emit ${cell.id} --fixture ${cell.fixtures[0].name} --dry-run`
      : `capcli inspect ${cell.id} --turns`;
  out.push(line(`> next: ${nextCmd}`, w));
  return out.join("\n");
}

export function formatInspectTurnCore(turn: InspectTurnResult, w: (s: string) => number): string {
  return [
    line(`outcome: ${turn.outcome}${turn.error_code !== null ? `  ${turn.error_code}` : ""}`, w),
    line(`signal:  ${turn.target}  (${turn.signal_id})`, w),
    line(`permit:  ${turn.permit_id}  scope=${turn.scope_key}  budget_spent=${turn.budget_spent}`, w),
    ...(turn.pre_state_json !== null ? [line(`pre_state: ${turn.pre_state_json}`, w)] : []),
    line(`remedy:  ${turn.remedy}`, w),
    line(`> next: ${turn.next_command}`, w),
  ].join("\n");
}

export function formatInspectSessionCore(res: InspectSessionResult, w: (s: string) => number): string {
  const summary = Object.entries(res.outcomes)
    .map(([k, v]) => `${k} ${v}`)
    .join("  ");
  const out = [line(`session ${res.session_id}  ${res.turns} turns  ${summary}`, w)];
  if (res.last_error !== null) out.push(line(`last error: ${res.last_error}${res.last_turn_id ? ` (${res.last_turn_id})` : ""}`, w));
  if (res.last_remedy !== null) out.push(line(`last remedy: ${res.last_remedy}`, w));
  const nextCmd = res.last_turn_id !== null ? `capcli inspect ${res.last_turn_id}` : "capcli status --caps";
  out.push(line(`> next: ${nextCmd}`, w));
  return out.join("\n");
}

export function formatInspectCorrCore(corr: InspectCorrResult, w: (s: string) => number): string {
  const out = [line(`corr ${corr.corr_id} (${corr.turns.length} turns)`, w)];
  for (const [i, t] of corr.turns.entries()) {
    const branch = i === corr.turns.length - 1 ? "└─" : "├─";
    out.push(line(`${branch} ${t.turn_id}  ${t.target}  ${t.outcome}${t.error_code ? ` ${t.error_code}` : ""}`, w));
  }
  const nextCmd = corr.turns[0] !== undefined ? `capcli inspect ${corr.turns[0].turn_id}` : "capcli status --caps";
  out.push(line(`> next: ${nextCmd}`, w));
  return out.join("\n");
}

export function formatInspectResourceCore(res: InspectResourceResult, w: (s: string) => number): string {
  return [
    line(`resource: ${res.resource_id}  ops=${res.static.ops.join(",")}`, w),
    line(`ambiguous: ${res.live.ambiguous}  webhook=${res.static.has_webhook}`, w),
    line("> next: capcli status --caps", w),
  ].join("\n");
}

export function formatDriftCore(entries: readonly DriftEntry[], w: (s: string) => number): string {
  if (entries.length === 0) return [line("drift: none", w), line("> next: capcli status --caps", w)].join("\n");
  return [
    ...entries.map((e) => line(`${e.kind} ${e.id}  ${e.change} (${e.detail})`, w)),
    line("> next: capcli verify && capcli apply", w),
  ].join("\n");
}

export function formatDryRunCore(res: SimulateTurnResult | FixtureDryRunResult, w: (s: string) => number): string {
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
  out.push(line("state_modified: false", w));
  out.push(line("> next: capcli status --caps", w));
  return out.join("\n");
}
