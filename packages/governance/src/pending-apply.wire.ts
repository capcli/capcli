import {
  CHANGE_CLASSES,
  DiagCode,
  PENDING_APPLY_STATUSES,
  type QueuedApplyRow,
  type QueuedApplyStatus,
  RUNTIME_ENVS,
  createCapcliError,
  decodeStruct,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";

const TRANSITIONS: readonly QueuedApplyStatus[] = ["approved", "rejected", "expired"];

const decodeRow = (row: unknown): QueuedApplyRow =>
  decodeStruct(
    row,
    {
      id: { kind: "string" },
      root_id: { kind: "string" },
      bundle_sha256: { kind: "string" },
      base_bundle_sha: { kind: "string", nullable: true },
      env: { kind: "enum", values: RUNTIME_ENVS },
      change_class: { kind: "enum", values: CHANGE_CLASSES },
      proposed_by: { kind: "string" },
      created_at: { kind: "int" },
      status: { kind: "enum", values: PENDING_APPLY_STATUSES },
    },
    { label: "pending_applies row", code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" },
  );

const assertNowMs = (now_ms: number): void => {
  if (!Number.isSafeInteger(now_ms) || now_ms < 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `now_ms must be a non-negative integer (got ${now_ms})`,
      culprit: "caller",
    });
};

export function insertPendingApply(db: SqliteSession, row: QueuedApplyRow, now_ms: number): QueuedApplyRow {
  assertNowMs(now_ms);
  if (row.status !== "pending")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `pending apply insert requires status pending (got ${row.status})`,
      culprit: "caller",
    });
  return db.transaction(() => {
    db.run(
      "INSERT OR IGNORE INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.root_id, row.bundle_sha256, row.base_bundle_sha, row.env, row.change_class, row.proposed_by, now_ms, row.status],
    );
    const stored = getPendingApply(db, row.id);
    if (stored === null)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `pending apply vanished ${row.id}`, culprit: "engine" });
    return stored;
  });
}

export function getPendingApply(db: SqliteSession, pendingId: string): QueuedApplyRow | null {
  const row = db.get<unknown>(
    "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE id = ?",
    [pendingId],
  );
  return row === null ? null : decodeRow(row);
}

export function listPendingApplies(db: SqliteSession, status?: QueuedApplyStatus): readonly QueuedApplyRow[] {
  const rows =
    status === undefined
      ? db.all<unknown>(
          "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies ORDER BY created_at DESC, id ASC",
        )
      : db.all<unknown>(
          "SELECT id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC",
          [status],
        );
  return rows.map(decodeRow);
}

export function countPendingAppliesForRoot(db: SqliteSession, rootId: string): number {
  const row = db.get<unknown>("SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]);
  if (row === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "pending_applies count query returned no row", culprit: "engine" });
  return decodeStruct(row, { cnt: { kind: "int" } }, { label: "pending_applies count", code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" })
    .cnt;
}

export function transitionPendingApply(db: SqliteSession, pendingId: string, to: QueuedApplyStatus, now_ms: number): QueuedApplyRow {
  assertNowMs(now_ms);
  if (!TRANSITIONS.includes(to))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid pending apply transition to ${String(to)}; closed map is pending -> approved | rejected | expired`,
      culprit: "caller",
    });
  return db.transaction(() => {
    const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ? AND status = 'pending'", [to, pendingId]);
    if (res.changes === 0) {
      const existing = getPendingApply(db, pendingId);
      if (existing === null)
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `pending apply not found ${pendingId}`, culprit: "caller" });
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid pending apply transition ${existing.status} -> ${to} for ${pendingId}; closed map is pending -> approved | rejected | expired`,
        culprit: "caller",
      });
    }
    return requirePendingApplyRow(db, pendingId);
  });
}

const requirePendingApplyRow = (db: SqliteSession, pendingId: string): QueuedApplyRow => {
  const row = getPendingApply(db, pendingId);
  if (row === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `pending apply vanished ${pendingId}`, culprit: "engine" });
  return row;
};

export function refreshPendingApplyBase(
  db: SqliteSession,
  pendingId: string,
  baseBundleSha: string | null,
  now_ms: number,
): QueuedApplyRow {
  assertNowMs(now_ms);
  return db.transaction(() => {
    const res = db.run("UPDATE pending_applies SET base_bundle_sha = ?, created_at = ? WHERE id = ? AND status = 'pending'", [
      baseBundleSha,
      now_ms,
      pendingId,
    ]);
    if (res.changes === 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `pending apply ${pendingId} is not pending; cannot refresh its base`,
        culprit: "caller",
      });
    return requirePendingApplyRow(db, pendingId);
  });
}
