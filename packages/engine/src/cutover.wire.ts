import {
  CHANGE_CLASSES,
  type CellStateUpgrade,
  DiagCode,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  PENDING_APPLY_STATUSES,
  type QueuedApplyRow,
  type QueuedApplyStatus,
  RUNTIME_ENVS,
  type SignalPayloadUpgrade,
  type SnapshotBackupResult,
  assertSnapshotId,
  decodeStruct,
  failCore,
  objectEntries,
  safeTargetCellParts,
} from "@capcli/protocol";
import {
  type SqlScalar,
  type SqliteSession,
  newTraceId,
  nowMs,
  rename,
  sha256Hex,
  unlinkFile,
  vacuumSqliteInto,
  writeStderrJsonLog,
} from "@capcli/runtime";
import type {
  CellSqlRow,
  EngineStore,
  MirrorBinding,
  MirrorTarget,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  SignalIdTargetSqlRow,
  StaleSignalSqlRow,
} from "./engine.types.js";
import { acquireDbReplacementLocks, readDbInstanceId, stageVerifiedSnapshotCopy, unlinkStaleWalSidecars } from "./instance.wire.js";
import { openEngineStore } from "./instance.wire.js";
import { insertJournalInTxn, systemJournalInsert } from "./journal.wire.js";
import { BUNDLE_CHANGED_TARGET } from "./log.wire.js";
import { assertMirrorFreshForWrite, pushRestoredMirrorSnapshot, shipMirrorForWrite } from "./mirror.wire.js";
import { buildCellIndexDdlCore, decodeCellRow } from "./store-schema.core.js";
import { readRuntimeMeta } from "./store.wire.js";
import { bumpMutationSeq, bumpedCount, inImmediateTxn, withStoreDb } from "./store.wire.js";

export function readPendingUpcastCells(store: EngineStore): readonly PendingCellUpcastRow[] {
  return withStoreDb(store, "ro", (db) =>
    db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL").map((row) => {
      const d = decodeCellRow(row);
      return {
        cellType: d.cell_type,
        scopeKey: d.scope_key,
        partitionKey: d.partition_key,
        stateEpoch: d.state_epoch,
        schemaVer: d.schema_ver,
        jsonState: d.json_state,
      };
    }),
  );
}
export function readPendingUpcastSignals(store: EngineStore): readonly PendingSignalUpcastRow[] {
  return withStoreDb(store, "ro", (db) =>
    db
      .all<SignalIdTargetSqlRow>("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')")
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        schemaVer: r.schema_ver,
        payloadRef: r.payload_ref,
      })),
  );
}
const runUpcastInTxn = (db: SqliteSession, sql: string, params: readonly SqlScalar[], remedy: string): void => {
  if (db.run(sql, params).changes !== 1) failCore(DiagCode.E_CAS_DRIFT, remedy, "caller");
};
function upcastCellsInTxn(db: SqliteSession, upgrades: readonly CellStateUpgrade[]): void {
  for (const u of upgrades)
    runUpcastInTxn(
      db,
      "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
      [u.to_schema_ver, u.next_json_state, u.cell_type, u.scope_key, u.partition_key, u.expected_epoch],
      `cell upcast epoch drift ${u.cell_type}:${u.partition_key}`,
    );
}
function upcastSignalsInTxn(db: SqliteSession, upgrades: readonly SignalPayloadUpgrade[]): void {
  for (const s of upgrades)
    runUpcastInTxn(
      db,
      "UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND schema_ver < ? AND status IN ('queued','leased')",
      [s.to_schema_ver, s.next_payload_ref, s.signal_id, s.to_schema_ver],
      `signal upcast drift ${s.signal_id}`,
    );
}
function expireStaleQueuedSignalsInTxn(db: SqliteSession, targetSchemaVers?: Readonly<Record<string, number>>): number {
  const queued = db.all<StaleSignalSqlRow>("SELECT id, target, schema_ver FROM signals WHERE status = 'queued'");
  const cellVer = new Map<string, number>(
    targetSchemaVers !== undefined
      ? objectEntries(targetSchemaVers)
      : db
          .all<{ cell_type: string; schema_ver: number }>(
            "SELECT cell_type, MAX(schema_ver) AS schema_ver FROM cells WHERE deleted_at IS NULL GROUP BY cell_type",
          )
          .map((r): readonly [string, number] => [r.cell_type, r.schema_ver]),
  );
  let expired = 0;
  for (const sig of queued) {
    const { cell_type: cellId } = safeTargetCellParts(sig.target);
    const liveVer = cellId.length > 0 ? cellVer.get(cellId) : undefined;
    if (liveVer !== undefined && sig.schema_ver < liveVer) {
      expired += db.run("UPDATE signals SET status = 'expired' WHERE id = ? AND status = 'queued'", [sig.id]).changes;
    }
  }
  return expired;
}
interface CutoverSwapFact {
  readonly direction: "forward" | "rollback";
  readonly schema_hash: string;
}

const FORWARD_CUTOVER_SWAP: CutoverSwapFact = { direction: "forward", schema_hash: "" };

export interface CutoverCommitResult {
  readonly commit_seq: number;
  readonly from_sha: string | null;
  readonly to_sha: string;
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((byte, idx) => byte === b[idx]);

export async function commitCutoverAtomic(
  store: EngineStore,
  input: FullCutoverCommitInput,
  swap: CutoverSwapFact = FORWARD_CUTOVER_SWAP,
  mirror?: MirrorBinding,
): Promise<CutoverCommitResult> {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expected_base_sha) {
    failCore(DiagCode.E_CAS_DRIFT, `cutover base ${activeSha ?? "none"} != ${input.expected_base_sha ?? "none"}`, "caller");
  }
  const ddlStatements: string[] = [];
  for (const cellId of Object.keys(input.cell_indexes).sort()) {
    const specs = input.cell_indexes[cellId];
    if (specs !== undefined) ddlStatements.push(...buildCellIndexDdlCore(cellId, specs, sha256Hex, input.max_indexes));
  }
  const schema_hash = swap.schema_hash.length > 0 ? swap.schema_hash : sha256Hex(input.bundle.registry_json);
  const start = nowMs();
  try {
    return await commitCutoverInTxn(store, input, swap.direction, schema_hash, mirror, ddlStatements);
  } finally {
    const elapsed = nowMs() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      writeStderrJsonLog("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}

async function commitCutoverInTxn(
  store: EngineStore,
  input: FullCutoverCommitInput,
  direction: CutoverSwapFact["direction"],
  schema_hash: string,
  mirror: MirrorBinding | undefined,
  ddlStatements: readonly string[],
): Promise<CutoverCommitResult> {
  const lease = await assertMirrorFreshForWrite(store, mirror, input.now_ms);
  const result = inImmediateTxn(store, (db) => {
    for (const stmt of ddlStatements) db.exec(stmt);
    const base =
      db.get<{ active_bundle_sha: string | null }>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1")?.active_bundle_sha ?? null;
    if (base !== input.expected_base_sha)
      failCore(DiagCode.E_CAS_DRIFT, `cutover base ${base ?? "none"} != ${input.expected_base_sha ?? "none"}`, "caller");
    const existingBundle = db.get<{ registry_json: string; contracts_dts: string; artifacts_zst: Uint8Array }>(
      "SELECT registry_json, contracts_dts, artifacts_zst FROM applied_bundles WHERE bundle_sha256 = ? LIMIT 1",
      [input.bundle.bundle_sha256],
    );
    if (existingBundle === null) {
      db.run(
        "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
        [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, input.now_ms],
      );
    } else if (
      existingBundle.registry_json !== input.bundle.registry_json ||
      existingBundle.contracts_dts !== input.bundle.contracts_dts ||
      !bytesEqual(existingBundle.artifacts_zst, input.bundle.artifacts_zst)
    ) {
      failCore(
        DiagCode.E_CAS_DRIFT,
        `applied bundle ${input.bundle.bundle_sha256} already exists with different content; refusing to swap to divergent bundle content under the same sha`,
        "caller",
      );
    }
    upcastCellsInTxn(db, input.cell_upgrades);
    upcastSignalsInTxn(db, input.signal_upgrades);
    expireStaleQueuedSignalsInTxn(db, input.cell_schema_vers);
    if (input.approve_pending_id !== undefined) {
      const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approve_pending_id]);
      if (res.changes !== 1) failCore(DiagCode.E_CONTRACT_VIOLATION, `pending apply not pending ${input.approve_pending_id}`, "caller");
    }
    db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [input.bundle.bundle_sha256]);
    const commitSeq = bumpMutationSeq(db, "state");
    insertJournalInTxn(
      db,
      systemJournalInsert({
        turn_id: `bundle_changed_${commitSeq}`,
        target: BUNDLE_CHANGED_TARGET,
        cell_type: "",
        partition_key: "",
        scope_key: "",
        nowMs: input.now_ms,
        state_diff_json: JSON.stringify({
          from_sha: base,
          to_sha: input.bundle.bundle_sha256,
          direction,
          schema_hash: schema_hash,
        }),
        commit_seq: commitSeq,
        state_epoch: 0,
        schema_ver: 1,
        taint: "clean",
        post_state_zst: null,
      }),
    );
    return { commit_seq: commitSeq, from_sha: base, to_sha: input.bundle.bundle_sha256 };
  });
  await shipMirrorForWrite(store, mirror, input.now_ms, lease);
  return result;
}
export function expireStaleSignals(store: EngineStore): number {
  return bumpedCount(store, (db) => expireStaleQueuedSignalsInTxn(db));
}

export interface PendingApplyRepo {
  readonly insert: (row: QueuedApplyRow, now_ms: number) => QueuedApplyRow;
  readonly get: (id: string) => QueuedApplyRow | null;
  readonly list: (status?: QueuedApplyStatus) => readonly QueuedApplyRow[];
  readonly countForRoot: (rootId: string) => number;
  readonly transition: (id: string, to: QueuedApplyStatus, now_ms: number) => QueuedApplyRow;
  readonly refreshBase: (id: string, baseBundleSha: string | null, now_ms: number) => QueuedApplyRow;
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
    countForRoot: (rootId) =>
      withStoreDb(store, "ro", (db) => {
        const row = db.get<unknown>("SELECT COUNT(*) AS cnt FROM pending_applies WHERE root_id = ? AND status = 'pending'", [rootId]);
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
    refreshBase: (id, baseBundleSha, now_ms) => {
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

function vacuumBackup(store: EngineStore, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `unsafe backup destDir ${destDir}`, "caller");
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  withStoreDb(store, "rw", (db) => vacuumSqliteInto(db, destDir, filePath));
  return { snapshot_id: snapshotId, file_path: filePath };
}

const beginSnapshotReplace = (
  dbPath: string,
  snapshotPath: string,
  prepare?: (tmp: string) => void,
): { readonly tmp: string; readonly release: () => void } => {
  const tmp = `${dbPath}.restore-${newTraceId()}.tmp`;
  try {
    stageVerifiedSnapshotCopy(snapshotPath, tmp);
    prepare?.(tmp);
    const locks = acquireDbReplacementLocks(dbPath, tmp);
    try {
      unlinkStaleWalSidecars(dbPath);
      rename(tmp, dbPath);
      unlinkStaleWalSidecars(tmp);
    } catch (err) {
      locks.release();
      throw err;
    }
    return { tmp, release: () => locks.release() };
  } catch (err) {
    unlinkFile(tmp);
    unlinkStaleWalSidecars(tmp);
    throw err;
  }
};

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  beginSnapshotReplace(dbPath, snapshotPath).release();
}

export function createBackupSnapshot(store: EngineStore, destDir: string, nowMs: number): SnapshotBackupResult {
  const snapshotId = `snap_${nowMs}_${newTraceId().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, nowMs: number, mirror?: MirrorTarget): Promise<void> {
  const replace = beginSnapshotReplace(dbPath, snapshotPath, (tmp) => openEngineStore(tmp, { kind: "bootstrap" }).close());
  try {
    if (mirror !== undefined) {
      await pushRestoredMirrorSnapshot(mirror.config, dbPath, readDbInstanceId(dbPath), nowMs, mirror.s3);
    }
  } catch (err) {
    unlinkFile(replace.tmp);
    unlinkStaleWalSidecars(replace.tmp);
    throw err;
  } finally {
    replace.release();
  }
}
