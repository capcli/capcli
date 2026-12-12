import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RawBaselineRow, RawSyncDbHandle } from "./dyffr.types";

const RAW_COLUMNS: readonly string[] = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];

function isRawBaselineRow(value: unknown): value is RawBaselineRow {
  return typeof value === "object" && value !== null && RAW_COLUMNS.every((col) => col in value);
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(ddl);
  return {
    getRow: (scope: string, stateDigest: string): RawBaselineRow | null => {
      const row = db
        .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
        .get(scope, stateDigest);
      return isRawBaselineRow(row) ? row : null;
    },
    putRow: (row: RawBaselineRow, maxBaselinesPerScope: number): void => {
      db.run(
        "INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)",
        [row.scope, row.state_digest, row.cas, row.read_epoch, row.bundle_sha, row.entities_json],
      );
      db.run(
        "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
        [row.scope, row.scope, maxBaselinesPerScope],
      );
    },
    close: () => db.close(),
  };
}

export function resolveDyffrHmacKeyAdapter(hmacKeyPath: string, masterKey?: string): string {
  if (masterKey !== undefined && masterKey.length > 0) {
    return new Bun.CryptoHasher("sha256").update(`capcli:dyffr_hmac:${masterKey}`).digest("hex");
  }
  if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  mkdirSync(dirname(hmacKeyPath), { recursive: true });
  const generated = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
  writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600 });
  return generated;
}
