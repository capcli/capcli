import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type BlobRefInput,
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type PermitGrantResult,
  type PermitSummary,
  type Principal,
  type RuntimeMetaRow,
  type Taint,
  createCapcliError,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import type {
  BootPragmaSnapshot,
  CutoverCommitInput,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  ScopedBlobRecord,
} from "./driver.types";
import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
import type { CellRow, PermitRow } from "./store.types";

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();
const optSqlNum = (r: Record<string, unknown>, k: string): number | null => {
  const v = r[k];
  if (v !== null && (typeof v !== "number" || !Number.isFinite(v)))
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
  return v;
};
const reqBlob = (r: Record<string, unknown>, k: string): Uint8Array => {
  const v = r[k];
  if (!(v instanceof Uint8Array)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite blob ${k}`, "engine");
  return v;
};
const getPair = (store: EngineStoreHandle): DbPair => {
  const pair = POOLS.get(store);
  if (pair === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
  return pair;
};
export const withRwDb = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T => fn(getPair(store).rw);
export const withRoDb = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T => fn(getPair(store).ro);
export const inImmediateTxn = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T =>
  withRwDb(store, (db) => db.transaction(() => fn(db)).immediate());

const decodePermitRow = (value: unknown): PermitRow => {
  const r = asSqlRecord(value);
  const principal = reqSqlStr(r, "principal");
  const taint = reqSqlStr(r, "taint");
  if (principal !== "human" && principal !== "agent" && principal !== "service")
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit principal", "engine");
  if (taint !== "clean" && taint !== "untrusted") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit taint", "engine");
  return {
    id: reqSqlStr(r, "id"),
    root_id: reqSqlStr(r, "root_id"),
    token_hash: reqSqlStr(r, "token_hash"),
    principal: principal as Principal,
    taint: taint as Taint,
    scope_key: reqSqlStr(r, "scope_key"),
    rights_json: reqSqlStr(r, "rights_json"),
    webhook_resource: optSqlStr(r, "webhook_resource"),
    turn_budget: reqSqlNum(r, "turn_budget"),
    paused_until: optSqlNum(r, "paused_until"),
    expires_at: optSqlNum(r, "expires_at"),
    revoked_at: optSqlNum(r, "revoked_at"),
  };
};
const toPermitSummary = (row: PermitRow): PermitSummary => {
  const parsed = parseJcs(row.rights_json);
  if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === "string"))
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights", "engine");
  return {
    id: row.id,
    root_id: row.root_id,
    principal: row.principal,
    taint: row.taint,
    scope_key: row.scope_key,
    rights: parsed,
    webhook_resource: row.webhook_resource,
    turn_budget: row.turn_budget,
    paused_until: row.paused_until,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
  };
};
const decodeCellRow = (value: unknown): CellRow => {
  const r = asSqlRecord(value);
  return {
    cell_type: reqSqlStr(r, "cell_type"),
    scope_key: reqSqlStr(r, "scope_key"),
    partition_key: reqSqlStr(r, "partition_key"),
    schema_ver: reqSqlNum(r, "schema_ver"),
    state_epoch: reqSqlNum(r, "state_epoch"),
    taint: reqSqlStr(r, "taint") as Taint,
    json_state: reqSqlStr(r, "json_state"),
    status: reqSqlStr(r, "status") as CellRow["status"],
    paused_until: optSqlNum(r, "paused_until"),
    retired_at: optSqlNum(r, "retired_at"),
    deleted_at: optSqlNum(r, "deleted_at"),
    last_ts: reqSqlNum(r, "last_ts"),
  };
};

export function openSqliteDbAdapter(dbPath: string): EngineStoreHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const rw = new Database(dbPath, { create: true });
  rw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const ver = asSqlRecord(rw.query("PRAGMA user_version").get());
  if (reqSqlNum(ver, "user_version") === 0) rw.exec("PRAGMA user_version = 1;");
  const ro = new Database(dbPath, { readonly: true });
  ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
  const handle: EngineStoreHandle = {
    dbPath,
    close: () => {
      const pair = POOLS.get(handle);
      if (pair === undefined) return;
      POOLS.delete(handle);
      pair.ro.close();
      pair.rw.close();
    },
  };
  POOLS.set(handle, { rw, ro });
  return handle;
}

export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
  return withRwDb(store, (db) => ({
    journalMode: reqSqlStr(asSqlRecord(db.query("PRAGMA journal_mode").get()), "journal_mode"),
    synchronous: reqSqlNum(asSqlRecord(db.query("PRAGMA synchronous").get()), "synchronous"),
    userVersion: reqSqlNum(asSqlRecord(db.query("PRAGMA user_version").get()), "user_version"),
  }));
}

export function execSqliteDdlAdapter(store: EngineStoreHandle, statements: readonly string[]): void {
  withRwDb(store, (db) => {
    for (const sql of statements) db.exec(sql);
  });
}

export function readRuntimeMetaAdapter(store: EngineStoreHandle): RuntimeMetaRow {
  const row = withRoDb(store, (db) => db.query("SELECT * FROM runtime_meta WHERE id = 1").get());
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "runtime_meta uninitialized", "engine");
  const r = asSqlRecord(row);
  return {
    id: 1,
    instance_id: reqSqlStr(r, "instance_id"),
    write_seq: reqSqlNum(r, "write_seq"),
    active_bundle_sha: optSqlStr(r, "active_bundle_sha"),
    instance_config_json: reqSqlStr(r, "instance_config_json"),
    mirror_epoch: reqSqlNum(r, "mirror_epoch"),
    mirror_gen: reqSqlNum(r, "mirror_gen"),
    heartbeat_ts: reqSqlNum(r, "heartbeat_ts"),
  };
}

export function seedRuntimeMetaAdapter(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void {
  inImmediateTxn(store, (db) => {
    db.run(
      "INSERT OR IGNORE INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, Date.now()],
    );
  });
}

export function readAppliedBundleAdapter(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
  const row = withRoDb(store, (db) => db.query("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?").get(bundleSha));
  if (row === null) return null;
  const r = asSqlRecord(row);
  return {
    bundle_sha256: reqSqlStr(r, "bundle_sha256"),
    registry_json: reqSqlStr(r, "registry_json"),
    contracts_dts: reqSqlStr(r, "contracts_dts"),
    artifacts_zst: reqBlob(r, "artifacts_zst"),
    created_at: reqSqlNum(r, "created_at"),
  };
}

export function readPendingUpcastCellsAdapter(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  return withRoDb(store, (db) =>
    db
      .query("SELECT cell_type, scope_key, partition_key, state_epoch, schema_ver, json_state FROM cells WHERE deleted_at IS NULL")
      .all()
      .map((row) => {
        const r = asSqlRecord(row);
        return {
          cellType: reqSqlStr(r, "cell_type"),
          scopeKey: reqSqlStr(r, "scope_key"),
          partitionKey: reqSqlStr(r, "partition_key"),
          stateEpoch: reqSqlNum(r, "state_epoch"),
          schemaVer: reqSqlNum(r, "schema_ver"),
          jsonState: reqSqlStr(r, "json_state"),
        };
      }),
  );
}

export function readPendingUpcastSignalsAdapter(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  return withRoDb(store, (db) =>
    db
      .query("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')")
      .all()
      .map((row) => {
        const r = asSqlRecord(row);
        return {
          signalId: reqSqlStr(r, "id"),
          target: reqSqlStr(r, "target"),
          schemaVer: reqSqlNum(r, "schema_ver"),
          payloadRef: reqSqlStr(r, "payload_ref"),
        };
      }),
  );
}

export function commitCutoverAtomicAdapter(store: EngineStoreHandle, input: CutoverCommitInput): void {
  inImmediateTxn(store, (db) => {
    const curr = optSqlStr(asSqlRecord(db.query("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1").get()), "active_bundle_sha");
    if (curr !== input.expectedBaseSha)
      throw createCapcliError("E_CAS_DRIFT", `cutover base ${curr ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
    db.run(
      "INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)",
      [input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, Date.now()],
    );
    for (const u of input.cellUpgrades) {
      const res = db.run(
        "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
        [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
      );
      if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`, "caller");
    }
    for (const s of input.signalUpgrades) {
      db.run("UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND status IN ('queued','leased')", [
        s.toSchemaVer,
        s.nextPayloadRef,
        s.signalId,
      ]);
    }
    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + ? WHERE id = 1", [
      input.bundle.bundle_sha256,
      input.writeSeqDelta,
    ]);
  });
}

export function repairQuarantinedCellAdapter(
  store: EngineStoreHandle,
  scopeKey: string,
  cellType: string,
  partitionKey: string,
  dropPoison: boolean,
): CellRepairResult {
  return inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
      [cellType, scopeKey, partitionKey],
    );
    if (res.changes === 0)
      throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${cellType}:${partitionKey}`, "caller");
    if (dropPoison) {
      const pattern = partitionKey === "_singleton" ? `${cellType}.%` : `${cellType}:${partitionKey}.%`;
      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target LIKE ?", [scopeKey, pattern]);
    }
    return { cell_type: cellType, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
  });
}

export function putBlobAdapter(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime: string,
  _strictIsolation: boolean,
  ref?: BlobRefInput,
): string {
  const sha = createHash("sha256").update(bytes).digest("hex");
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, Date.now()]);
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
      sha,
      ref?.scopeKey ?? scopeKey,
      ref?.refKind ?? "upload",
      ref?.refId ?? sha,
    ]);
  });
  return sha;
}

export function getBlobAdapter(store: EngineStoreHandle, sha256: string): ScopedBlobRecord | null {
  return withRoDb(store, (db) => {
    const row = db.query("SELECT * FROM blobs WHERE sha256 = ?").get(sha256);
    if (row === null) return null;
    const r = asSqlRecord(row);
    const scopes = db
      .query("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?")
      .all(sha256)
      .map((s) => reqSqlStr(asSqlRecord(s), "scope_key"));
    return {
      blob: {
        sha256: reqSqlStr(r, "sha256"),
        bytes: reqBlob(r, "bytes"),
        mime: reqSqlStr(r, "mime"),
        created_at: reqSqlNum(r, "created_at"),
      },
      scopes,
    };
  });
}

export function attachBlobRefAdapter(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  inImmediateTxn(store, (db) => {
    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
      sha256,
      ref.scopeKey,
      ref.refKind,
      ref.refId,
    ]);
  });
}

export function detachBlobRefsAdapter(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return inImmediateTxn(
    store,
    (db) => db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes,
  );
}

export function readPermitByHashAdapter(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
  const row = withRoDb(store, (db) => db.query("SELECT * FROM permits WHERE token_hash = ? LIMIT 1").get(tokenHash));
  return row === null ? null : decodePermitRow(row);
}

export function insertPermitAdapter(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
  inImmediateTxn(store, (db) => {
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
  });
  return result;
}

export function revokePermitAdapter(store: EngineStoreHandle, permitId: string): boolean {
  return inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [Date.now(), permitId]);
    if (res.changes === 0) return false;
    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [permitId]);
    return true;
  });
}

export function listPermitsAdapter(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
  return withRoDb(store, (db) => {
    const rows =
      scopeKey !== undefined && scopeKey !== "*"
        ? db.query("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC").all(scopeKey)
        : db.query("SELECT * FROM permits ORDER BY id ASC").all();
    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
  });
}

export function inspectPermitAdapter(store: EngineStoreHandle, permitId: string): PermitSummary | null {
  const row = withRoDb(store, (db) => db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId));
  return row === null ? null : toPermitSummary(decodePermitRow(row));
}

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

export function readDbInstanceIdAdapter(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing runtime_meta", "engine");
    return reqSqlStr(asSqlRecord(row), "instance_id");
  } finally {
    db.close();
  }
}

export function readWebhookPermitAdapter(store: EngineStoreHandle, resourceId: string): PermitRow | null {
  const row = withRoDb(store, (db) =>
    db.query("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1").get(resourceId),
  );
  return row === null ? null : decodePermitRow(row);
}

export function readActiveCellsAdapter(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
  return withRoDb(store, (db) => {
    const rows =
      scopeKey !== "*"
        ? db.query("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?").all(scopeKey)
        : db.query("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'").all();
    return rows.map(decodeCellRow);
  });
}
