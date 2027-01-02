import {
  CHANGE_CLASSES,
  DiagCode,
  PENDING_APPLY_STATUSES,
  type QueuedApplyRow,
  type QueuedApplyStatus,
  RUNTIME_ENVS,
  decodeStruct,
  failCore,
} from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import type { EngineStore } from "./engine.types.js";
import { inImmediateTxn, withStoreDb } from "./store.wire.js";

export interface PendingApplyRepo {
  readonly insert: (row: QueuedApplyRow, now_ms: number) => QueuedApplyRow;
  readonly get: (id: string) => QueuedApplyRow | null;
  readonly list: (status?: QueuedApplyStatus) => readonly QueuedApplyRow[];
  readonly count_for_root: (root_id: string) => number;
  readonly transition: (id: string, to: QueuedApplyStatus, now_ms: number) => QueuedApplyRow;
  readonly refresh_base: (id: string, baseBundleSha: string | null, now_ms: number) => QueuedApplyRow;
}

const PENDING_APPLY_COLS = "id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status";
const PENDING_APPLY_TRANSITIONS: readonly QueuedApplyStatus[] = ["approved", "rejected", "expired"];

const decodePendingApplyRow = (row: unknown): QueuedApplyRow =>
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

const assertPendingApplyNowMs = (now_ms: number): void => {
  if (!Number.isSafeInteger(now_ms) || now_ms < 0)
    failCore(DiagCode.E_CONTRACT_VIOLATION, `now_ms must be a non-negative integer (got ${now_ms})`, "caller");
};

const getPendingApplyInTxn = (db: SqliteSession, id: string): QueuedApplyRow | null => {
  const row = db.get<unknown>(`SELECT ${PENDING_APPLY_COLS} FROM pending_applies WHERE id = ?`, [id]);
  return row === null ? null : decodePendingApplyRow(row);
};

const requirePendingApplyInTxn = (db: SqliteSession, id: string): QueuedApplyRow => {
  const row = getPendingApplyInTxn(db, id);
  if (row === null) failCore(DiagCode.E_SCHEMA_DRIFT, `pending apply vanished ${id}`, "engine");
  return row;
};

export function pendingApplies(store: EngineStore): PendingApplyRepo {
  return {
    insert: (row, now_ms) => {
      assertPendingApplyNowMs(now_ms);
      if (row.status !== "pending")
        failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply insert requires status pending (got ${row.status})`, "caller");
      return inImmediateTxn(store, (db) => {
        db.run(`INSERT OR IGNORE INTO pending_applies (${PENDING_APPLY_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          row.id,
          row.root_id,
          row.bundle_sha256,
          row.base_bundle_sha,
          row.env,
          row.change_class,
          row.proposed_by,
          now_ms,
          row.status,
        ]);
        return requirePendingApplyInTxn(db, row.id);
      });
    },
    get: (id) => withStoreDb(store, "ro", (db) => getPendingApplyInTxn(db, id)),
    list: (status) =>
      withStoreDb(store, "ro", (db) =>
        (status === undefined
          ? db.all<unknown>(`SELECT ${PENDING_APPLY_COLS} FROM pending_applies ORDER BY created_at DESC, id ASC`)
          : db.all<unknown>(`SELECT ${PENDING_APPLY_COLS} FROM pending_applies WHERE status = ? ORDER BY created_at DESC, id ASC`, [status])
        ).map(decodePendingApplyRow),
      ),
    count_for_root: (root_id) =>
      withStoreDb(store, "ro", (db) => {
        const row = db.get<unknown>("SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [root_id]);
        if (row === null) failCore(DiagCode.E_SCHEMA_DRIFT, "pending_applies count query returned no row", "engine");
        return decodeStruct(
          row,
          { cnt: { kind: "int" } },
          { label: "pending_applies count", code: DiagCode.E_SCHEMA_DRIFT, culprit: "engine" },
        ).cnt;
      }),
    transition: (id, to, now_ms) => {
      assertPendingApplyNowMs(now_ms);
      if (!PENDING_APPLY_TRANSITIONS.includes(to))
        failCore(
          DiagCode.E_CONTRACT_VIOLATION,
          `invalid pending apply transition to ${String(to)}; closed map is pending -> approved | rejected | expired`,
          "caller",
        );
      return inImmediateTxn(store, (db) => {
        const res = db.run("UPDATE pending_applies SET status = ? WHERE id = ? AND status = 'pending'", [to, id]);
        if (res.changes === 0) {
          const existing = getPendingApplyInTxn(db, id);
          if (existing === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply not found ${id}`, "caller");
          failCore(
            DiagCode.E_CONTRACT_VIOLATION,
            `invalid pending apply transition ${existing.status} -> ${to} for ${id}; closed map is pending -> approved | rejected | expired`,
            "caller",
          );
        }
        return requirePendingApplyInTxn(db, id);
      });
    },
    refresh_base: (id, baseBundleSha, now_ms) => {
      assertPendingApplyNowMs(now_ms);
      return inImmediateTxn(store, (db) => {
        const res = db.run("UPDATE pending_applies SET base_bundle_sha = ?, created_at = ? WHERE id = ? AND status = 'pending'", [
          baseBundleSha,
          now_ms,
          id,
        ]);
        if (res.changes === 0)
          failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply ${id} is not pending; cannot refresh its base`, "caller");
        return requirePendingApplyInTxn(db, id);
      });
    },
  };
}
