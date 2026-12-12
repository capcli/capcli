import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { type EntityRecord, isJsonObject, parseJsonValue } from "@dyffr/contracts";
import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types";

interface BaselineRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
  readonly entities_json: string;
}

const BASELINE_COLUMNS: readonly string[] = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
const BASELINE_DDL =
  "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";

function isBaselineRow(value: unknown): value is BaselineRow {
  return typeof value === "object" && value !== null && BASELINE_COLUMNS.every((col) => col in value);
}

function parseEntities(rawJson: string): readonly EntityRecord[] {
  const parsed = parseJsonValue(rawJson);
  return parsed !== null && Array.isArray(parsed) ? parsed.filter(isJsonObject) : [];
}

export function openSyncCacheDbAdapter(config: SurfaceSyncDbConfig): SyncDbHandle {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = new Database(config.dbPath);
  db.exec(BASELINE_DDL);
  return {
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const row = db
        .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
        .get(scope, stateDigest);
      if (!isBaselineRow(row)) return null;
      return {
        scope: row.scope,
        stateDigest: row.state_digest,
        cas: row.cas,
        entities: parseEntities(row.entities_json),
        readEpoch: row.read_epoch,
        bundleSha: row.bundle_sha,
      };
    },
    putBaseline: (record: CachedBaselineRecord): void => {
      db.run(
        "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
        [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, JSON.stringify(record.entities)],
      );
    },
    close: () => db.close(),
  };
}

export function resolveDyffrHmacKeyAdapter(config: SurfaceSyncDbConfig): DyffrHmacConfig {
  mkdirSync(dirname(config.hmacKeyPath), { recursive: true });
  return { algorithm: "hmac-sha256", key: readFileSync(config.hmacKeyPath, { encoding: "utf8" }) };
}
