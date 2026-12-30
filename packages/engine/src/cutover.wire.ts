import {
  type CellStateUpgrade,
  DiagCode,
  FROZEN_LIMITS,
  type FullCutoverCommitInput,
  type SignalPayloadUpgrade,
  createCapcliError,
  objectEntries,
  safeTargetCellParts,
} from "@capcli/protocol";
import type { SqlScalar } from "@capcli/protocol";
import { type SqliteSession, nowMs, sha256Hex, writeStderrJsonLog } from "@capcli/runtime";
import type { MirrorBinding, PendingCellUpcastRow, PendingSignalUpcastRow } from "./driver.types.js";
import { insertJournalInTxn, systemJournalInsert } from "./journal.wire.js";
import { BUNDLE_CHANGED_TARGET } from "./log.core.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { decodeCellRow } from "./row-decode.core.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
import { assertMirrorSyncVerifiableSync } from "./store-policy.core.js";
import { buildCellIndexDdlCore } from "./store-schema.core.js";
import { bumpMutationSeq, inImmediateTxn, withEngineDb } from "./store-txn.wire.js";
import type { CellSqlRow, EngineStore, SignalIdTargetSqlRow, StaleSignalSqlRow } from "./store.types.js";

export function readPendingUpcastCells(store: EngineStore): readonly PendingCellUpcastRow[] {
  return withEngineDb(store, "ro", (db) =>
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
  return withEngineDb(store, "ro", (db) =>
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
  if (db.run(sql, params).changes !== 1) throw createCapcliError({ code: DiagCode.E_CAS_DRIFT, remedy, culprit: "caller" });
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
  readonly schemaHash: string;
}

const FORWARD_CUTOVER_SWAP: CutoverSwapFact = { direction: "forward", schemaHash: "" };

interface CutoverCommitResult {
  readonly commitSeq: number;
  readonly fromSha: string | null;
  readonly toSha: string;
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
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `cutover base ${activeSha ?? "none"} != ${input.expected_base_sha ?? "none"}`,
      culprit: "caller",
    });
  }
  const ddlStatements: string[] = [];
  for (const cellId of Object.keys(input.cell_indexes).sort()) {
    const specs = input.cell_indexes[cellId];
    if (specs !== undefined) ddlStatements.push(...buildCellIndexDdlCore(cellId, specs, sha256Hex, input.max_indexes));
  }
  const schemaHash = swap.schemaHash.length > 0 ? swap.schemaHash : sha256Hex(input.bundle.registry_json);
  const start = nowMs();
  try {
    return await commitCutoverInTxn(store, input, swap.direction, schemaHash, mirror, ddlStatements);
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
  schemaHash: string,
  mirror: MirrorBinding | undefined,
  ddlStatements: readonly string[],
): Promise<CutoverCommitResult> {
  const lease = await assertMirrorFreshForWrite(store, mirror, input.now_ms);
  const result = inImmediateTxn(store, (db) => {
    for (const stmt of ddlStatements) db.exec(stmt);
    const base =
      db.get<{ active_bundle_sha: string | null }>("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1")?.active_bundle_sha ?? null;
    if (base !== input.expected_base_sha)
      throw createCapcliError({
        code: DiagCode.E_CAS_DRIFT,
        remedy: `cutover base ${base ?? "none"} != ${input.expected_base_sha ?? "none"}`,
        culprit: "caller",
      });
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
      throw createCapcliError({
        code: DiagCode.E_CAS_DRIFT,
        remedy: `applied bundle ${input.bundle.bundle_sha256} already exists with different content; refusing to swap to divergent bundle content under the same sha`,
        culprit: "caller",
      });
    }
    upcastCellsInTxn(db, input.cell_upgrades);
    upcastSignalsInTxn(db, input.signal_upgrades);
    expireStaleQueuedSignalsInTxn(db, input.cell_schema_vers);
    if (input.approve_pending_id !== undefined) {
      const res = db.run("UPDATE pending_applies SET status = 'approved' WHERE id = ? AND status = 'pending'", [input.approve_pending_id]);
      if (res.changes !== 1)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `pending apply not pending ${input.approve_pending_id}`,
          culprit: "caller",
        });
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
          schema_hash: schemaHash,
        }),
        commit_seq: commitSeq,
        state_epoch: 0,
        schema_ver: 1,
        taint: "clean",
        post_state_zst: null,
      }),
    );
    return { commitSeq, fromSha: base, toSha: input.bundle.bundle_sha256 };
  });
  await shipMirrorForWrite(store, mirror, input.now_ms, lease);
  return result;
}
export function expireStaleSignals(store: EngineStore): number {
  assertMirrorSyncVerifiableSync(store);
  return store.txn.bumpedCount((db) => expireStaleQueuedSignalsInTxn(db));
}
