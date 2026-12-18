import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCapcliError } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

const reqStr = (rec: Record<string, unknown>, k: string): string => {
  const v = rec[k];
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
  return v;
};

const reqNum = (rec: Record<string, unknown>, k: string): number => {
  const v = rec[k];
  if (typeof v !== "number" || !Number.isFinite(v)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sync_db column ${k}`, "engine");
  return v;
};

const asRecord = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt sync_db row", "engine");
  }
  return Object.fromEntries(Object.entries(value));
};

const prefixRange = (prefix: string): readonly [string, string] => [
  prefix,
  `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`,
];

function readBaselineCandidates(
  db: Database,
  scopeOrPrefix: string,
  stateOrPrefix: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
  const [sMin, sMax] = prefixRange(scopeOrPrefix);
  const [dMin, dMax] = prefixRange(stateOrPrefix);
  return db
    .query(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
    )
    .all(sMin, sMax, dMin, dMax)
    .map((row) => {
      const r = asRecord(row);
      return {
        scope: reqStr(r, "scope"),
        stateDigest: reqStr(r, "state_digest"),
        cas: reqStr(r, "cas"),
        readEpoch: reqNum(r, "read_epoch"),
        bundleSha: reqStr(r, "bundle_sha"),
        entitiesJson: reqStr(r, "entities_json"),
      };
    });
}

function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scopeOrPrefix.length === 0) return [];
  const [sMin, sMax] = prefixRange(scopeOrPrefix);
  return db
    .query("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
    .all(sMin, sMax)
    .map((row) => {
      const r = asRecord(row);
      return { scope: reqStr(r, "scope"), metaJson: reqStr(r, "meta_json") };
    });
}

function writeBaselineRow(db: Database, record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number): void {
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.stateDigest,
      record.cas,
      record.readEpoch,
      record.bundleSha,
      entitiesJson,
    ]);
    db.run(
      "DELETE FROM baselines WHERE scope = ? AND rowid NOT IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT ?)",
      [record.scope, record.scope, maxBaselinesPerScope],
    );
  })();
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(ddl);
  return {
    findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
    putRow: (record: CachedBaselineRecord, entitiesJson: string, maxBaselinesPerScope: number) =>
      writeBaselineRow(db, record, entitiesJson, maxBaselinesPerScope),
    findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
    putScopeMeta: (scope: string, metaJson: string) => {
      db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
    },
    close: () => db.close(),
  };
}

export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
  if (existsSync(hmacKeyPath)) return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return generated;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
    throw err;
  }
}
