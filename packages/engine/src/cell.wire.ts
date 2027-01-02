import {
  type AdmissionEmitResult,
  type BlobRefInput,
  type BlobRow,
  type CellMode,
  type CellRepairResult,
  DiagCode,
  type IoReply,
  type JcsObject,
  type RegistryJson,
  SIGNAL_PRIORITIES,
  type SchemaNode,
  type SignalRecord,
  canonicalizeJcs,
  deriveTurnUuid,
  failCore,
  fromEntries,
  isJcsObject,
  parseCellRef,
  parseJcs,
  parseSignalTarget,
  pickOneOf,
  resolvePartition,
  safeTargetCellParts,
  utf8Bytes,
} from "@capcli/protocol";
import { type SqlScalar, type SqliteSession, hmacSha256Hex, reqSqlBlob, sha256Bytes, zstdCompressBytes } from "@capcli/runtime";
import type {
  BlobScopeSqlRow,
  CellRow,
  CellSqlRow,
  CorrIdSqlRow,
  CorrSignalRecord,
  EngineStore,
  ScopedBlobRecord,
  SignalInsert,
  SignalRow,
  SignalSqlRow,
} from "./engine.types.js";
import { insertJournalInTxn, systemJournalInsert } from "./journal.wire.js";
import { redactSecrets } from "./registry.core.js";
import { decodeCellRow, decodeSignalRow, inFilterClauseCore, mergeClauseSetsCore } from "./store-schema.core.js";
import { cachedRegistry } from "./store.wire.js";
import { readAppliedBundle, readRuntimeMeta } from "./store.wire.js";
import { activeRegistryJson, bumpMutationSeq, bumpedCount, countRows, inImmediateTxn, withStoreDb } from "./store.wire.js";

export function countAffectedCells(store: EngineStore, cellIds: readonly string[]): number {
  if (cellIds.length === 0) return 0;
  return withStoreDb(store, "ro", (db) =>
    countRows(
      db,
      `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")})`,
      cellIds,
    ),
  );
}
export function countLiveCellsByType(store: EngineStore, cellIds: readonly string[]): Readonly<Record<string, number>> {
  if (cellIds.length === 0) return {};
  return withStoreDb(store, "ro", (db) => {
    const rows = db.all<{ cell_type: string; cnt: number }>(
      `SELECT cell_type, COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND cell_type IN (${cellIds.map(() => "?").join(", ")}) GROUP BY cell_type`,
      cellIds,
    );
    return fromEntries(rows.map((r) => [r.cell_type, r.cnt]));
  });
}
export function readCellJsonState(store: EngineStore, cellType: string, scopeKey: string, partitionKey: string): JcsObject | null {
  const row = withStoreDb(store, "ro", (db) =>
    db.get<Pick<CellSqlRow, "json_state">>(
      "SELECT json_state FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
      [cellType, scopeKey, partitionKey],
    ),
  );
  if (row === null) return null;
  const parsed = parseJcs(row.json_state);
  return isJcsObject(parsed) ? parsed : null;
}
export function readActiveCells(store: EngineStore, scopeKey: string): readonly CellRow[] {
  return withStoreDb(store, "ro", (db) => {
    const rows =
      scopeKey !== "*"
        ? db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?", [scopeKey])
        : db.all<CellSqlRow>("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'");
    return rows.map(decodeCellRow);
  });
}

interface CellSnapshotFilter {
  readonly cellTypes?: readonly string[] | undefined;
  readonly scopeKeys?: readonly string[] | undefined;
}

export function readSnapshotCells(store: EngineStore, filter: CellSnapshotFilter): readonly CellRow[] {
  const { clauses, params } = mergeClauseSetsCore(
    inFilterClauseCore("cell_type", filter.cellTypes),
    inFilterClauseCore("scope_key", filter.scopeKeys),
  );
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return withStoreDb(store, "ro", (db) =>
    db.all<CellSqlRow>(`SELECT * FROM cells${where} ORDER BY cell_type ASC, scope_key ASC, partition_key ASC`, params).map(decodeCellRow),
  );
}

function insertSignalRowInTxn(db: SqliteSession, s: SignalInsert, targetCell: string | null, partitionKey: string | null): void {
  db.run(
    "INSERT OR IGNORE INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      s.id,
      s.target,
      targetCell,
      s.payload_ref,
      s.permit_id,
      s.root_id,
      s.scope_key,
      s.corr_id,
      s.causation_id,
      s.cancel_key,
      s.deliver_at,
      s.idempotency_key,
      s.priority,
      s.schema_ver,
      s.precondition_json,
      s.taint,
      s.attempts ?? 0,
      s.leased_until ?? null,
      s.status,
      s.audit_meta_json,
      partitionKey,
    ],
  );
}

interface DedupSignalRow {
  readonly id: string;
  readonly corr_id: string;
  readonly payload_ref: string;
}

export const findDedupSignalInTxn = (
  db: SqliteSession,
  input: { readonly scopeKey: string; readonly target: string; readonly idempotencyKey: string; readonly dedupGlobal: boolean },
): DedupSignalRow | null =>
  input.dedupGlobal
    ? db.get<DedupSignalRow>("SELECT id, corr_id, payload_ref FROM signals WHERE idempotency_key = ? LIMIT 1", [input.idempotencyKey])
    : db.get<DedupSignalRow>(
        "SELECT id, corr_id, payload_ref FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1",
        [input.scopeKey, input.target, input.idempotencyKey],
      );

type ReplySourceRow = Omit<
  Pick<SignalRecord, "permit_id" | "root_id" | "corr_id" | "priority" | "schema_ver" | "taint">,
  "priority" | "taint"
> & { readonly priority: string; readonly taint: string };

export const readReplySourceInTxn = (db: SqliteSession, signalId: string): ReplySourceRow | null =>
  db.get<ReplySourceRow>("SELECT permit_id, root_id, corr_id, priority, schema_ver, taint FROM signals WHERE id = ? LIMIT 1", [signalId]);

export function replayDlqSignal(store: EngineStore, signalId: string, dryRun: boolean, atMs: number): AdmissionEmitResult {
  const find = (db: SqliteSession): CorrIdSqlRow => {
    const row = db.get<CorrIdSqlRow>(
      "SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1",
      [signalId, signalId],
    );
    if (row === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `dlq signal not found ${signalId}`, "caller");
    return row;
  };
  if (dryRun) {
    const row = withStoreDb(store, "ro", find);
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: false, deduplicated: false };
  }
  return inImmediateTxn(store, (db) => {
    const row = find(db);
    const changes = db.run(
      "UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'",
      [atMs, row.id],
    ).changes;
    if (changes !== 1) failCore(DiagCode.E_CAS_DRIFT, `dlq signal changed during replay ${row.id}`, "caller");
    bumpMutationSeq(db, "meta");
    return { signal_id: row.id, corr_id: row.corr_id, state_modified: true, deduplicated: false };
  });
}

export const cancelSignal = (store: EngineStore, cancelKey: string, scopeKey: string): number => {
  return bumpedCount(
    store,
    (db) =>
      db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [
        cancelKey,
        scopeKey,
        scopeKey,
      ]).changes,
  );
};

export const readLeasedTurnCount = (store: EngineStore): number =>
  withStoreDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'leased'"));

export function readSignalsByCorrScoped(store: EngineStore, corrId: string, scopeKey: string): readonly CorrSignalRecord[] {
  const scoped = scopeKey !== "*";
  const sql = `SELECT id, target, status, attempts, deliver_at, leased_until FROM signals WHERE corr_id = ?${scoped ? " AND scope_key = ?" : ""} ORDER BY deliver_at ASC, id ASC`;
  const params: SqlScalar[] = scoped ? [corrId, scopeKey] : [corrId];
  return withStoreDb(store, "ro", (db) =>
    db
      .all<{ id: string; target: string; status: string; attempts: number; deliver_at: number; leased_until: number | null }>(sql, params)
      .map((r) => ({
        signalId: r.id,
        target: r.target,
        status: r.status,
        attempts: r.attempts,
        deliverAt: r.deliver_at,
        leasedUntil: r.leased_until,
      })),
  );
}

const registryConcurrency = (store: EngineStore, db: SqliteSession, cellId: string) => {
  const row = db.get<{ active_bundle_sha: string | null; registry_json: string | null }>(
    "SELECT m.active_bundle_sha AS active_bundle_sha, b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  if (row === null || row.registry_json === null) return undefined;
  const registry = cachedRegistry(store, row.registry_json, row.active_bundle_sha);
  return registry?.cells[cellId]?.concurrency;
};
const deriveInsertPartition = (
  store: EngineStore,
  db: SqliteSession,
  s: SignalInsert,
): { readonly targetCell: string | null; readonly partitionKey: string | null } => {
  let parsed: ReturnType<typeof parseSignalTarget> | null = null;
  try {
    parsed = parseSignalTarget(s.target);
  } catch {
    parsed = null;
  }
  const targetCell = s.target_cell ?? (parsed?.kind === "cell" ? parsed.cell_id : null);
  try {
    const concurrency =
      (s.partition_key !== undefined && s.partition_key !== null) || targetCell === null
        ? undefined
        : registryConcurrency(store, db, targetCell);
    const resolved = resolvePartition(
      {
        parsed: parsed ?? undefined,
        target_cell: s.target_cell,
        stored: s.partition_key,
        concurrency,
        payload:
          concurrency?.mode === "partitioned" && !(parsed?.kind === "cell" && parsed.partition_key !== undefined)
            ? parseJcs(s.payload_ref)
            : undefined,
      },
      "insert",
    );
    return { targetCell: resolved.cell_id, partitionKey: resolved.partition_key };
  } catch {
    return { targetCell, partitionKey: null };
  }
};

export function insertSignalInTxn(store: EngineStore, db: SqliteSession, s: SignalInsert): void {
  const derived = deriveInsertPartition(store, db, s);
  insertSignalRowInTxn(db, s, derived.targetCell, derived.partitionKey);
}

interface EnqueueReplyInput {
  readonly store: EngineStore;
  readonly db: SqliteSession;
  readonly outboxId: string;
  readonly scopeKey: string;
  readonly replyTo: string;
  readonly signalId: string;
  readonly reply: IoReply;
  readonly dedupPrefix: string;
  readonly nowMs: number;
  readonly priorityOverride?: SignalInsert["priority"] | undefined;
}

export function enqueueReplyInTxn(input: EnqueueReplyInput): void {
  const { store, db, outboxId, scopeKey, replyTo, signalId, reply, dedupPrefix, nowMs, priorityOverride } = input;
  const src = readReplySourceInTxn(db, signalId);
  const srcPriority = src !== null ? pickOneOf(SIGNAL_PRIORITIES, src.priority) : undefined;
  if (src !== null && priorityOverride === undefined && srcPriority === undefined)
    failCore(DiagCode.E_SCHEMA_DRIFT, `corrupt signal priority ${src.priority}`, "engine");
  insertSignalInTxn(store, db, {
    id: `${dedupPrefix}_${outboxId}`,
    partition_key: null,
    target: replyTo,
    target_cell: null,
    payload_ref: canonicalizeJcs(reply),
    permit_id: src?.permit_id ?? "",
    root_id: src?.root_id ?? "",
    scope_key: scopeKey,
    corr_id: src?.corr_id ?? outboxId,
    causation_id: signalId,
    cancel_key: null,
    deliver_at: nowMs,
    idempotency_key: `${dedupPrefix}:${outboxId}`,
    priority: priorityOverride ?? srcPriority ?? "WORK",
    schema_ver: src?.schema_ver ?? 1,
    precondition_json: null,
    taint: src?.taint === "clean" ? "clean" : "untrusted",
    status: "queued",
    audit_meta_json: null,
  });
}

export const CELL_ROW_SQL =
  "SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1";
const EPOCH_SQL = "SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? LIMIT 1";
export const readLiveEpochInTxn = (db: SqliteSession, cell: string, scope: string, pk: string): number =>
  cell.length === 0 ? 0 : (db.get<{ state_epoch: number }>(EPOCH_SQL, [cell, scope, pk])?.state_epoch ?? 0);
export type TargetCellPart = { readonly cellId: string; readonly pk: string };
export const resolveSignalCellPart = (
  target: string,
  tc: string | null,
  reg: RegistryJson | null,
  payload?: string,
  stored?: string | null,
): TargetCellPart | null => {
  if (target.startsWith("io.")) return null;
  const parsed = parseSignalTarget(target);
  const cellId = tc ?? (parsed.kind === "cell" ? parsed.cell_id : null);
  const concurrency = cellId === null ? undefined : reg?.cells[cellId]?.concurrency;
  const needsPayload =
    payload !== undefined &&
    !stored &&
    concurrency?.mode === "partitioned" &&
    !(parsed.kind === "cell" && parsed.partition_key !== undefined);
  const resolved = resolvePartition(
    {
      parsed,
      target_cell: tc,
      stored,
      concurrency,
      payload: needsPayload ? parseJcs(payload) : undefined,
    },
    "claim",
  );
  return resolved.cell_id === null || resolved.partition_key === null ? null : { cellId: resolved.cell_id, pk: resolved.partition_key };
};

export const cancelAwaitTimeoutsInTxn = (db: SqliteSession, signalId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled' WHERE causation_id = ? AND cancel_key IS NOT NULL AND status = 'queued'", [signalId]);
};

export const cancelQueuedSignalsForPermitInTxn = (db: SqliteSession, permitId: string): void => {
  db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE (permit_id = ? OR root_id = ?) AND status = 'queued'", [
    permitId,
    permitId,
  ]);
};

const reclaimLeasedSignalInTxn = (db: SqliteSession, signalId: string): boolean =>
  db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE id = ? AND status = 'leased'", [signalId]).changes === 1;

export const dlqPoisonSignalInTxn = (db: SqliteSession, signalId: string, auditMetaJson: string): number =>
  db.run("UPDATE signals SET status = 'dlq', attempts = attempts + 1, audit_meta_json = ? WHERE id = ? AND status = 'queued'", [
    auditMetaJson,
    signalId,
  ]).changes;

export const leaseSignalInTxn = (
  db: SqliteSession,
  signalId: string,
  leaseUntil: number,
  partitionKey: string | null,
  nowMs: number,
): boolean =>
  db.run(
    "UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1, partition_key = ? WHERE id = ? AND status = 'queued' AND deliver_at <= ?",
    [leaseUntil, partitionKey, signalId, nowMs],
  ).changes === 1;

export function repairQuarantinedCell(
  store: EngineStore,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
  nowMs: number,
): CellRepairResult {
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry: RegistryJson | null = cachedRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
  const registryCellModeOf = (cellId: string): CellMode | undefined => registry?.cells[cellId]?.concurrency.mode;
  const parsed = parseCellRef(cellTarget);
  const partitionKey = parsed.partition_key ?? (registryCellModeOf(parsed.cell_id) === "singleton" ? "_singleton" : undefined);
  if (partitionKey === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `repair target missing partition key ${cellTarget}`, "caller");
  return inImmediateTxn(store, (db) => {
    const cell = db.get<Pick<CellRow, "scope_key" | "schema_ver" | "state_epoch" | "taint" | "json_state">>(
      "SELECT scope_key, schema_ver, state_epoch, taint, json_state FROM cells WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL LIMIT 1",
      [parsed.cell_id, scopeKey, scopeKey, partitionKey],
    );
    if (cell === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `quarantined cell not found ${parsed.cell_id}:${partitionKey}`, "caller");
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND (? = '*' OR scope_key = ?) AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [parsed.cell_id, scopeKey, scopeKey, partitionKey],
    );
    if (res.changes !== 1)
      failCore(DiagCode.E_CAS_DRIFT, `quarantined cell changed during repair ${parsed.cell_id}:${partitionKey}`, "caller");
    let dropped = 0;
    if (dropPoison) {
      const prefix = partitionKey === "_singleton" ? `${parsed.cell_id}.` : `${parsed.cell_id}:${partitionKey}.`;
      dropped = db.run(
        "UPDATE signals SET status = 'cancelled' WHERE (? = '*' OR scope_key = ?) AND status = 'dlq' AND target >= ? AND target < ?",
        [scopeKey, scopeKey, prefix, `${prefix}\u{10FFFF}`],
      ).changes;
    }
    const commitSeq = bumpMutationSeq(db, "state");
    insertJournalInTxn(
      db,
      systemJournalInsert({
        turn_id: `cell_repair_${commitSeq}`,
        target: `${parsed.cell_id}.repair`,
        cell_type: parsed.cell_id,
        partition_key: partitionKey,
        scope_key: cell.scope_key,
        nowMs,
        state_diff_json: JSON.stringify({ status: "active", dropped_poison: dropPoison, dropped_dlq: dropped }),
        commit_seq: commitSeq,
        state_epoch: cell.state_epoch,
        schema_ver: cell.schema_ver,
        taint: cell.taint,
        post_state_zst: zstdCompressBytes(utf8Bytes(cell.json_state)),
      }),
    );
    return { cell_type: parsed.cell_id, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}

const insertBlobRefInTxn = (db: SqliteSession, sha256: string, ref: BlobRefInput): void => {
  db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
    sha256,
    ref.scope_key,
    ref.ref_kind,
    ref.ref_id,
  ]);
};

export function putBlob(input: {
  readonly store: EngineStore;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly allowedMime: readonly string[];
  readonly maxBytes: number;
  readonly ref: BlobRefInput;
  readonly nowMs: number;
}): string {
  const { store, bytes, mime, allowedMime, maxBytes, ref, nowMs } = input;
  if (!Number.isInteger(bytes.byteLength) || bytes.byteLength < 0 || bytes.byteLength > maxBytes) {
    failCore(DiagCode.E_EGRESS_OVERFLOW, `blob ${bytes.byteLength} bytes exceeds ${maxBytes}`, "caller", {
      measured: bytes.byteLength,
      ceiling: maxBytes,
    });
  }
  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowedMime.some((m) => m.toLowerCase() === norm)) failCore(DiagCode.E_CONTRACT_VIOLATION, `disallowed blob mime ${mime}`, "caller");
  const sha = sha256Bytes(bytes);
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, nowMs]);
    insertBlobRefInTxn(db, sha, ref);
    bumpMutationSeq(db, "meta");
  });
  return sha;
}

export function getBlob(store: EngineStore, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = withStoreDb(store, "ro", (db): ScopedBlobRecord | null => {
    const row = db.get<Omit<BlobRow, "bytes"> & { readonly bytes: SqlScalar }>("SELECT * FROM blobs WHERE sha256 = ?", [sha256]);
    if (row === null) return null;
    const scopes = db.all<BlobScopeSqlRow>("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?", [sha256]).map((s) => s.scope_key);
    return { blob: { sha256: row.sha256, bytes: reqSqlBlob(row.bytes), mime: row.mime, created_at: row.created_at }, scopes };
  });
  if (found === null) return null;
  if (strictIsolation && scopeKey !== "*" && !found.scopes.includes(scopeKey))
    failCore(DiagCode.E_SCOPE_DENIED, `blob denied for scope ${scopeKey}`, "caller");
  return found.blob;
}

export function attachBlobRefRow(store: EngineStore, sha256: string, ref: BlobRefInput): void {
  inImmediateTxn(store, (db) => {
    insertBlobRefInTxn(db, sha256, ref);
    bumpMutationSeq(db, "meta");
  });
}

export function detachBlobRefsRow(store: EngineStore, scopeKey: string, refKind: string, refId: string): number {
  return bumpedCount(
    store,
    (db) => db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes,
  );
}

export const detachSignalBlobs = (db: SqliteSession, scopeKey: string, signalId: string): void => {
  db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = 'signal' AND ref_id = ?", [scopeKey, signalId]);
};

export const attachSignalBlobRefsInTxn = (db: SqliteSession, shas: readonly string[], scopeKey: string, signalId: string): void => {
  for (const sha of shas) insertBlobRefInTxn(db, sha, { scope_key: scopeKey, ref_kind: "signal", ref_id: signalId });
};

const reclaimSchemaOf = (registry: RegistryJson | null, sig: SignalRow): SchemaNode | null => {
  const parsed = parseSignalTarget(sig.target);
  if (parsed.kind === "cell") return registry?.cells[parsed.cell_id]?.messages[parsed.msg_name]?.schema ?? null;
  if (parsed.kind === "topic" && sig.target_cell !== null) return registry?.cells[sig.target_cell]?.subscribes[sig.target]?.schema ?? null;
  return null;
};

export const reclaimSignalsInTxn = (
  db: SqliteSession,
  nowMs: number,
  leaseReclaimCode: string,
  registry: RegistryJson | null,
  deadEpoch = false,
): number => {
  let reclaimed = 0;
  const sql = deadEpoch
    ? "SELECT * FROM signals WHERE status = 'leased'"
    : "SELECT * FROM signals WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?";
  for (const raw of db.all<SignalSqlRow>(sql, deadEpoch ? [] : [nowMs])) {
    const sig = decodeSignalRow(raw);
    if (!reclaimLeasedSignalInTxn(db, sig.id)) continue;
    reclaimed += 1;
    const { cell_type: cellType, partition_key: partitionKey } = safeTargetCellParts(sig.target, sig.target_cell);
    const schema = reclaimSchemaOf(registry, sig);
    const inputJson = schema !== null ? canonicalizeJcs(redactSecrets(parseJcs(sig.payload_ref), schema)) : sig.payload_ref;
    insertJournalInTxn(db, {
      turn_id: deriveTurnUuid(sig.permit_id, sig.id, sig.attempts, hmacSha256Hex),
      signal_id: sig.id,
      corr_id: sig.corr_id,
      target: sig.target,
      cell_type: cellType,
      partition_key: partitionKey,
      scope_key: sig.scope_key,
      permit_id: sig.permit_id,
      audit_meta_json: sig.audit_meta_json,
      input_json: inputJson,
      pre_state_json: null,
      prefetched_json: null,
      ctx_ts: nowMs,
      outcome: "cell_fault",
      duration_ms: 0,
      attempts: sig.attempts,
      budget_spent: 1,
      error_code: leaseReclaimCode,
      state_diff_json: null,
      effects_json: "[]",
      logs_json: canonicalizeJcs([`lease expired and reclaimed for ${sig.target}`]),
      ingest_ts: nowMs,
    });
  }
  return reclaimed;
};

export function reclaimDeadEpochLeases(store: EngineStore, prevHeartbeatTs: number, atMs: number): number {
  if (prevHeartbeatTs <= 0 || atMs - prevHeartbeatTs < 3_000) return 0;
  return bumpedCount(store, (db) => {
    const registry = cachedRegistry(store, activeRegistryJson(db));
    return reclaimSignalsInTxn(db, atMs, DiagCode.E_LEASE_RECLAIMED, registry, true);
  });
}
