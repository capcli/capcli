import {
  type AuthenticatedPermit,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type PermitAuthContext,
  type PermitGrantInput,
  type PermitGrantResult,
  type PermitSummary,
  type Principal,
  type RuntimeEnv,
  type Taint,
  canonicalizeJcs,
  failCore,
  isArrayOf,
  parseJcs,
} from "@capcli/protocol";
import { type SqliteSession, newTraceId, sha256Hex } from "@capcli/runtime";
import type { EngineStore, MirrorBinding } from "./engine.types.js";
import { withMirrorWriteLease } from "./mirror.wire.js";
import { cancelQueuedSignalsForPermitInTxn } from "./signal-queue.wire.js";
import type { PermitRow, PermitSqlRow } from "./store-rows.types.js";
import { decodePermitRow } from "./store-schema.core.js";
import { bumpMutationSeq, countRows, inImmediateTxn, withStoreDb } from "./store.wire.js";

export function parseRightsJsonCore(rightsJson: string): readonly string[] {
  const parsed = parseJcs(rightsJson);
  if (!isArrayOf(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
    failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt permit rights_json", "engine");
  }
  return parsed;
}

export function assertAgentIntentCore(principal: Principal, env: RuntimeEnv, intent: string | undefined, requireInNonDev = true): void {
  if (principal !== "agent") return;
  if (env === "dev" || (env !== "prod" && !requireInNonDev)) return;
  if (intent === undefined || intent.length === 0 || intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `agent operation requires --intent <= ${FROZEN_LIMITS.MAX_INTENT_CHARS} chars`, "caller");
  }
}

export function narrowScopeKey(permitScope: string, requestedScope?: string): string {
  if (permitScope.length === 0) failCore(DiagCode.E_SCOPE_DENIED, "empty permit scope", "caller");
  if (requestedScope === undefined) return permitScope;
  if (requestedScope.length === 0) failCore(DiagCode.E_SCOPE_DENIED, "empty requested scope", "caller");
  if (permitScope === "*" || requestedScope === permitScope) return requestedScope;
  failCore(DiagCode.E_SCOPE_DENIED, `scope ${requestedScope} escapes permit scope ${permitScope}`, "caller");
}

export const canSatisfyTaintCore = (signal_taint: Taint, require_clean: boolean): boolean => !require_clean || signal_taint === "clean";

export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
  if (!ctx.bearer_token) failCore(DiagCode.E_PERMIT_INVALID, "missing permit token", "caller");
  const active = assertPermitRowActiveCore(row, "permit", nowMs);
  const parsedRights = parseRightsJsonCore(active.rights_json);
  return {
    id: active.id,
    root_id: active.root_id,
    principal: active.principal,
    taint: active.taint,
    scope_key: active.scope_key,
    rights: parsedRights,
    turn_budget: active.turn_budget,
  };
}

interface PermitLivenessInput {
  readonly revoked: boolean;
  readonly expiresAt: number | null;
  readonly pausedUntil: number | null;
  readonly budget: number | null;
  readonly continuation?: boolean | undefined;
  readonly nowMs: number;
}

export function permitLivenessDenialsCore(
  input: PermitLivenessInput,
): readonly { readonly code: DiagnosticCode; readonly remedy: string }[] {
  const out: { readonly code: DiagnosticCode; readonly remedy: string }[] = [];
  if (input.revoked) out.push({ code: DiagCode.E_PERMIT_REVOKED, remedy: "permit revoked" });
  if (input.continuation !== true && input.expiresAt !== null && input.expiresAt <= input.nowMs)
    out.push({ code: DiagCode.E_PERMIT_INVALID, remedy: "permit expired" });
  if (input.pausedUntil !== null && input.pausedUntil > input.nowMs)
    out.push({ code: DiagCode.E_THRASH_COOLDOWN, remedy: "permit paused" });
  if (input.budget !== null && input.continuation !== true && input.budget <= 0)
    out.push({ code: DiagCode.E_BUDGET_EXHAUSTED, remedy: "permit budget exhausted" });
  return out;
}

export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
  if (row === null) failCore(DiagCode.E_PERMIT_INVALID, `missing ${label}`, "caller");
  const denied = permitLivenessDenialsCore({
    revoked: row.revoked_at !== null,
    expiresAt: row.expires_at,
    pausedUntil: row.paused_until,
    budget: row.turn_budget,
    nowMs,
  })[0];
  if (denied !== undefined) failCore(denied.code, denied.remedy.replace(/^permit/, label), "caller");
  return row;
}

export function buildNewPermitRecordCore(
  input: PermitGrantInput,
  scopedKey: string,
  permit_id: string,
  rawToken: string,
  tokenHash: string,
): { readonly row: PermitRow; readonly result: PermitGrantResult } {
  if (!Number.isInteger(input.turn_budget) || input.turn_budget < 0)
    failCore(DiagCode.E_CONTRACT_VIOLATION, "turn_budget must be non-negative int", "caller");
  if (scopedKey.length === 0) failCore(DiagCode.E_SCOPE_DENIED, "empty scope_key", "caller");
  return {
    row: {
      id: permit_id,
      root_id: input.root_id === "root" ? permit_id : input.root_id,
      token_hash: tokenHash,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      rights_json: canonicalizeJcs([...input.rights]),
      webhook_resource: input.webhook_resource ?? null,
      turn_budget: input.turn_budget,
      paused_until: null,
      expires_at: input.expires_at ?? null,
      revoked_at: null,
    },
    result: {
      permit_id: permit_id,
      token: rawToken,
      root_id: input.root_id === "root" ? permit_id : input.root_id,
      principal: input.principal,
      taint: input.taint,
      scope_key: scopedKey,
      turn_budget: input.turn_budget,
    },
  };
}

function permitSummaryCore(row: PermitRow): PermitSummary {
  const { token_hash: _tokenHash, rights_json, ...summary } = row;
  return { ...summary, rights: parseRightsJsonCore(rights_json) };
}

export function authenticatePermit(store: EngineStore, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
  const hash = ctx.bearer_token !== undefined && ctx.bearer_token.length > 0 ? sha256Hex(ctx.bearer_token) : "";
  const row = hash.length > 0 ? readPermitByHash(store, hash) : null;
  return assertActivePermitCore(row, ctx, nowMs);
}

function buildGrantRecord(input: PermitGrantInput): {
  readonly row: PermitRow;
  readonly result: PermitGrantResult;
} {
  const scopedKey = narrowScopeKey(input.scope_key);
  const permit_id = `perm_${newTraceId().replaceAll("-", "").slice(0, 12)}`;
  const rawToken = `cap_${newTraceId().replaceAll("-", "")}`;
  return buildNewPermitRecordCore(input, scopedKey, permit_id, rawToken, sha256Hex(rawToken));
}

export function grantPermit(store: EngineStore, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return insertPermit(store, built.row, built.result);
}

export function grantPermitFromGrantor(store: EngineStore, grantorPermitId: string, input: PermitGrantInput): PermitGrantResult {
  const built = buildGrantRecord(input);
  return grantPermitFromGrantorRow(store, grantorPermitId, built);
}

export function revokePermitRow(store: EngineStore, permit_id: string, nowMs: number): boolean {
  return inImmediateTxn(store, (db) => {
    const revoked = revokePermitAndCancelQueuedInTxn(db, permit_id, nowMs);
    if (revoked) bumpMutationSeq(db, "meta");
    return revoked;
  });
}

export async function revokePermit(store: EngineStore, permit_id: string, nowMs: number, mirror?: MirrorBinding): Promise<boolean> {
  return withMirrorWriteLease(
    store,
    mirror,
    nowMs,
    () => revokePermitRow(store, permit_id, nowMs),
    (revoked) => revoked,
  );
}

const insertPermitRowInTxn = (db: SqliteSession, row: PermitRow): void => {
  db.run(
    "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      row.id,
      row.root_id,
      row.token_hash,
      row.principal,
      row.taint,
      row.scope_key,
      row.rights_json,
      row.webhook_resource,
      row.turn_budget,
      row.paused_until,
      row.expires_at,
      row.revoked_at,
    ],
  );
};
function insertPermit(store: EngineStore, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
  inImmediateTxn(store, (db) => {
    insertPermitRowInTxn(db, row);
    bumpMutationSeq(db, "meta");
  });
  return result;
}
export function grantPermitFromGrantorRow(
  store: EngineStore,
  grantorPermitId: string,
  insert: { readonly row: PermitRow; readonly result: PermitGrantResult },
): PermitGrantResult {
  return inImmediateTxn(store, (db) => {
    const grantor = db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ?", [grantorPermitId]);
    if (grantor === null) failCore(DiagCode.E_PERMIT_INVALID, `grantor permit missing ${grantorPermitId}`, "caller");
    const grantorRow = decodePermitRow(grantor);
    if (grantorRow.revoked_at !== null) failCore(DiagCode.E_PERMIT_REVOKED, "grantor permit revoked", "caller");
    const units = Math.max(0, insert.row.turn_budget);
    if (grantorRow.root_id !== grantorRow.id) {
      const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [
        units,
        grantorRow.id,
        units,
      ]);
      if (res.changes === 0) failCore(DiagCode.E_BUDGET_EXHAUSTED, `grantor ${grantorRow.id} budget exhausted`, "caller");
    }
    insertPermitRowInTxn(db, insert.row);
    bumpMutationSeq(db, "meta");
    return insert.result;
  });
}
function revokePermitRowInTxn(db: SqliteSession, permit_id: string, nowMs: number): boolean {
  return db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [nowMs, permit_id]).changes !== 0;
}

export function revokePermitAndCancelQueuedInTxn(db: SqliteSession, permit_id: string | null | undefined, nowMs: number): boolean {
  if (permit_id === null || permit_id === undefined || permit_id.length === 0) return false;
  const revoked = revokePermitRowInTxn(db, permit_id, nowMs);
  if (revoked) cancelQueuedSignalsForPermitInTxn(db, permit_id);
  return revoked;
}

export const debitPermitBudgetInTxn = (db: SqliteSession, permit_id: string, units: number): boolean =>
  db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permit_id, units]).changes !== 0;
export function listPermitsRows(store: EngineStore, scope_key?: string): readonly PermitSummary[] {
  return withStoreDb(store, "ro", (db) => {
    const rows =
      scope_key !== undefined && scope_key !== "*"
        ? db.all<PermitSqlRow>("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC", [scope_key])
        : db.all<PermitSqlRow>("SELECT * FROM permits ORDER BY id ASC");
    return rows.map((row) => permitSummaryCore(decodePermitRow(row)));
  });
}
export function inspectPermitRow(store: EngineStore, permit_id: string): PermitSummary | null {
  const row = withStoreDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE id = ? LIMIT 1", [permit_id]));
  return row === null ? null : permitSummaryCore(decodePermitRow(row));
}
export function readPermitByHash(store: EngineStore, tokenHash: string): PermitRow | null {
  const row = withStoreDb(store, "ro", (db) => db.get<PermitSqlRow>("SELECT * FROM permits WHERE token_hash = ? LIMIT 1", [tokenHash]));
  return row === null ? null : decodePermitRow(row);
}
export function readWebhookPermit(store: EngineStore, resourceId: string): PermitRow | null {
  const row = withStoreDb(store, "ro", (db) =>
    db.get<PermitSqlRow>("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1", [resourceId]),
  );
  return row === null ? null : decodePermitRow(row);
}

export function recordDenialAndCount(store: EngineStore, permit_id: string, target: string, error_code: string, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    db.run("DELETE FROM denial_events WHERE created_at <= ?", [nowMs - 60_000]);
    db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [
      permit_id,
      target,
      error_code,
      nowMs,
    ]);
    bumpMutationSeq(db, "meta");
    return countRows(
      db,
      "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND target = ? AND error_code = ? AND created_at > ?",
      [permit_id, target, error_code, nowMs - 60_000],
    );
  });
}
export function penalizePermit(store: EngineStore, permit_id: string, penaltyUnits: number, pausedUntil: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?",
      [penaltyUnits, pausedUntil, permit_id],
    );
    if (res.changes === 0) failCore(DiagCode.E_CONTRACT_VIOLATION, `permit not found ${permit_id}`, "caller");
    bumpMutationSeq(db, "meta");
  });
}

export interface ThrashCheckResult {
  readonly blocked: boolean;
  readonly denial_count: number;
  readonly paused_until: number | null;
}

export function recordDenialAndCheckThrash(
  store: EngineStore,
  permit_id: string,
  target: string,
  error_code: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordDenialAndCount(store, permit_id, target, error_code, nowMs);
  const pausedUntil =
    denialCount < FROZEN_LIMITS.THRASH_CUTOFF
      ? null
      : nowMs + Math.min(300_000, 5_000 * 2 ** Math.min(denialCount - FROZEN_LIMITS.THRASH_CUTOFF, 10));
  if (pausedUntil !== null) penalizePermit(store, permit_id, denialCount, pausedUntil);
  return { blocked: pausedUntil !== null, denial_count: denialCount, paused_until: pausedUntil };
}
