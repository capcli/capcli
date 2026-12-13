import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

interface RawRow {
  readonly scope: string;
  readonly state_digest: string;
  readonly cas: string;
  readonly read_epoch: number;
  readonly bundle_sha: string;
  readonly entities_json: string;
}

function isRawRow(value: unknown): value is RawRow {
  const RAW_COLUMNS = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
  return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(ddl);
  return {
    getRow: (scope: string, stateDigest: string) => {
      const row = db
        .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
        .get(scope, stateDigest);
      if (!isRawRow(row)) return null;
      return {
        record: {
          scope: row.scope,
          stateDigest: row.state_digest,
          cas: row.cas,
          entities: [],
          readEpoch: row.read_epoch,
          bundleSha: row.bundle_sha,
        },
        entitiesJson: row.entities_json,
      };
    },
    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void => {
      db.transaction(() => {
        db.run(
          "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
          [record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, entitiesJson],
        );
        db.run(
          "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
          [record.scope, record.scope, maxBaselinesPerScope],
        );
      })();
    },
    close: () => db.close(),
  };
}

export function sha256TextAdapter(input: string): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
  if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  mkdirSync(dirname(hmacKeyPath), { recursive: true });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch {
    return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  }
}
