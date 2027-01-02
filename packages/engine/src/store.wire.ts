import {
  ARCHIVE_MODES,
  type BundleRow,
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type JcsValue,
  type MirrorLease,
  NON_EMPTY_STRING_SPEC,
  OPTIONAL_JCS_SPEC,
  RUNTIME_ENVS,
  type RegistryJson,
  type RuntimeEnv,
  type RuntimeMetaRow,
  SIM_MODES,
  type ServerConfig,
  type ServerKind,
  TOPOLOGY_MODES,
  type UrlLike,
  type WorkerSandboxMode,
  assertJcsObject,
  contractFail,
  decodeStruct,
  errorMessageOfCore,
  failCore,
  fromEntries,
  isArrayOf,
  normalizeVaultBackendCore,
  objectEntries,
  parseJcs,
  parseServerBinSpec,
  parseServerEnvSpec,
  parseSystemManifest,
  parseUrl,
} from "@capcli/protocol";
import {
  type SqlScalar,
  type SqlitePair,
  type SqliteSession,
  assertRuntimeEnvConfigCore,
  readEnvMap,
  readEnvVar,
  readOptionalTextFile,
  sha256Hex,
  writeStderrJsonLog,
} from "@capcli/runtime";
import type { EngineStore, RuntimeMetaSqlRow } from "./engine.types.js";
import { parseRegistryJsonCore } from "./registry.core.js";
import { assertMirrorNotFencedCore, assertMirrorWriteGateCore } from "./store-schema.core.js";

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const ENDPOINT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const WORKER_SANDBOX_MODES: readonly WorkerSandboxMode[] = ["required", "cooperative"];
const SERVER_KINDS: readonly ServerKind[] = ["view", "sink", "io", "sql_view"];
const SERVER_ID_RE = /^[a-z][a-z0-9_-]*$/;

const parseEndpoint = (name: string, raw: JcsValue): InstanceConfig["endpoints"][string] => {
  if (!ENDPOINT_NAME_RE.test(name)) contractFail(`invalid endpoint name ${JSON.stringify(name)}`);
  const obj = decodeStruct(
    raw,
    {
      base_url: { kind: "string", non_empty: true },
      egress_hosts: {
        kind: "custom",
        decode: (value) => {
          if (!isArrayOf(value) || value.length === 0) return contractFail(`endpoints.${name}.egress_hosts must be a non-empty array`);
          const hosts = value.map((h) => {
            if (typeof h !== "string" || !HOST_RE.test(h.toLowerCase()))
              return contractFail(`endpoints.${name}.egress_hosts entry ${JSON.stringify(h)} is not a hostname`);
            return h.toLowerCase();
          });
          if (new Set(hosts).size !== hosts.length) contractFail(`endpoints.${name}.egress_hosts has duplicates`);
          return hosts;
        },
      },
      allow_http: { kind: "boolean", optional: true },
    },
    { label: `endpoints.${name}` },
  );
  let url: UrlLike;
  try {
    url = parseUrl(obj.base_url);
  } catch {
    return contractFail(`endpoints.${name}.base_url ${JSON.stringify(obj.base_url)} is not a valid URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && obj.allow_http === true))
    contractFail(`endpoints.${name}.base_url must be https (http requires allow_http: true)`);
  if (url.username.length > 0 || url.password.length > 0) contractFail(`endpoints.${name}.base_url must not carry credentials`);
  const host = url.hostname.toLowerCase();
  if (!obj.egress_hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    contractFail(`endpoints.${name}.base_url host ${host} is not in egress_hosts`);
  return { base_url: obj.base_url, egress_hosts: obj.egress_hosts, ...(obj.allow_http === true ? { allow_http: true } : {}) };
};

const parseServer = (raw: JcsValue, profile: string): ServerConfig => {
  const obj = decodeStruct(
    raw,
    {
      id: NON_EMPTY_STRING_SPEC,
      kind: { kind: "enum", values: SERVER_KINDS },
      bin: OPTIONAL_JCS_SPEC,
      bin_sha256: OPTIONAL_JCS_SPEC,
      data_dir: NON_EMPTY_STRING_SPEC,
      read_after_write: { kind: "boolean" },
      max_restart_attempts: { kind: "int", min: 0, max: 100 },
      max_mem_mb: { kind: "int", min: 1, optional: true },
      env: OPTIONAL_JCS_SPEC,
      uid: { kind: "int", min: 0, optional: true },
      gid: { kind: "int", min: 0, optional: true },
    },
    { label: "servers[]" },
  );
  if (!SERVER_ID_RE.test(obj.id)) contractFail(`servers[].id ${JSON.stringify(obj.id)} must match ${SERVER_ID_RE.source}`);
  const rawObj = assertJcsObject(raw);
  const { bin, bin_sha256: binSha } = parseServerBinSpec(rawObj, {
    id: obj.id,
    kind: obj.kind,
    label: `servers[${obj.id}]`,
    require_bin_sha: profile === "isolated" || obj.kind === "view" || obj.kind === "sink",
    fail: contractFail,
  });
  if (obj.data_dir !== `private/servers/${obj.id}`) contractFail(`servers[${obj.id}].data_dir must equal private/servers/${obj.id}`);
  const env = parseServerEnvSpec(rawObj, `servers[${obj.id}]`, contractFail);
  return {
    id: obj.id,
    kind: obj.kind,
    data_dir: obj.data_dir,
    read_after_write: obj.read_after_write,
    max_restart_attempts: obj.max_restart_attempts,
    ...(bin !== undefined ? { bin } : {}),
    ...(binSha !== undefined ? { bin_sha256: binSha } : {}),
    ...(obj.uid !== undefined ? { uid: obj.uid } : {}),
    ...(obj.gid !== undefined ? { gid: obj.gid } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(obj.max_mem_mb !== undefined ? { max_mem_mb: obj.max_mem_mb } : {}),
  };
};

export function parseRuntimeInstanceConfigCore(instanceConfigJson: string, source = "instance config"): InstanceConfig {
  const code = source === "instance.json" ? DiagCode.E_CONTRACT_VIOLATION : DiagCode.E_SCHEMA_DRIFT;
  let parsed: JcsValue;
  try {
    parsed = parseJcs(instanceConfigJson);
  } catch (err) {
    failCore(code, `${source}: invalid JSON: ${errorMessageOfCore(err)}`, "caller");
  }
  try {
    const obj = decodeStruct(
      parsed,
      {
        env: { kind: "enum", values: RUNTIME_ENVS },
        profile: { kind: "enum", values: ["embedded", "isolated"] as const },
        servers: { kind: "array", items: { kind: "jcs" } },
        mirror_sync: { kind: "boolean" },
        topology_mode: { kind: "enum", values: TOPOLOGY_MODES },
        journal_archive_mode: { kind: "enum", values: ARCHIVE_MODES },
        sim: { kind: "struct", fields: { mode: { kind: "enum", values: SIM_MODES } } },
        endpoints: { kind: "record", values: { kind: "jcs" } },
        vault: {
          kind: "struct",
          fields: {
            backend: {
              kind: "custom",
              decode: (value) => normalizeVaultBackendCore(typeof value === "string" ? value : JSON.stringify(value), "vault.backend"),
            },
          },
        },
        bundle: {
          kind: "struct",
          optional: true,
          fields: {
            public_key: { kind: "string", optional: true, non_empty: true },
            require_signature: { kind: "boolean", optional: true },
          },
        },
        worker: {
          kind: "struct",
          optional: true,
          fields: { sandbox: { kind: "enum", values: WORKER_SANDBOX_MODES } },
        },
        max_workers: { kind: "int", min: 1, max: 64 },
      },
      { label: "instance config" },
    );
    const servers = obj.servers.map((entry) => parseServer(entry, obj.profile));
    const ids = new Set<string>();
    for (const server of servers) {
      if (ids.has(server.id)) contractFail(`duplicate servers[].id ${server.id}`);
      ids.add(server.id);
    }
    const bundle =
      obj.bundle === undefined
        ? undefined
        : {
            ...(obj.bundle.public_key !== undefined ? { public_key: obj.bundle.public_key.trim() } : {}),
            ...(obj.bundle.require_signature !== undefined ? { require_signature: obj.bundle.require_signature } : {}),
          };
    if (bundle?.public_key !== undefined && bundle.public_key.length === 0) contractFail("bundle.public_key must be a non-empty string");
    return {
      env: obj.env,
      profile: obj.profile,
      servers,
      mirror_sync: obj.mirror_sync,
      topology_mode: obj.topology_mode,
      journal_archive_mode: obj.journal_archive_mode,
      sim: obj.sim,
      endpoints: fromEntries(objectEntries(obj.endpoints).map(([k, v]) => [k, parseEndpoint(k, v)])),
      vault: obj.vault,
      ...(bundle === undefined ? {} : { bundle }),
      ...(obj.worker === undefined ? {} : { worker: obj.worker }),
      max_workers: obj.max_workers,
    };
  } catch (err) {
    if (err instanceof CapcliDomainError && !err.diagnostic.remedy.startsWith(`${source}: `))
      failCore(code, `${source}: ${err.diagnostic.remedy}`, "caller");
    throw err;
  }
}

export function readInstanceFileConfig(stateDir: string): InstanceConfig | null {
  const text = readOptionalTextFile(`${stateDir}/private/instance.json`);
  return text === null ? null : parseRuntimeInstanceConfigCore(text, "instance.json");
}

export function assertWorkspaceSystemManifest(workspaceDir: string): void {
  const text = readOptionalTextFile(`${workspaceDir}/system.manifest`);
  if (text !== null) parseSystemManifest(text);
}

export function assertRuntimeEnvConfig(): void {
  assertRuntimeEnvConfigCore(readEnvMap());
}

export function resolveWorkerSandboxMode(configured: WorkerSandboxMode | undefined, env: RuntimeEnv | undefined): WorkerSandboxMode {
  assertRuntimeEnvConfig();
  const envOverride = readEnvVar("CAPCLI_ENV");
  const runtimeEnv = env ?? (envOverride === "prod" || envOverride === "sim" ? envOverride : "dev");
  const base = configured ?? (runtimeEnv === "prod" ? "required" : "cooperative");
  if (readEnvVar("CAPCLI_WORKER_SANDBOX") === "required") return "required";
  return base;
}

export function latchMirrorFenceOnError(store: EngineStore, err: unknown): void {
  if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MIRROR_FENCED) markMirrorFenced(store);
}

const SEALED = Symbol("sealedEngineStore");

class SealedEngineStore implements EngineStore {
  readonly db_path: string;
  readonly #session: SqlitePair;
  readonly #readonly: boolean;
  readonly #releaseLocks: () => void;
  #mirrorLease: MirrorLease | null = null;
  #config: InstanceConfig | null = null;
  readonly #registryCache = new Map<string, RegistryJson>();
  readonly #commitListeners = new Set<() => void>();
  #inFlightTurns = 0;
  #mirrorFenced = false;
  #closed = false;

  constructor(dbPath: string, session: SqlitePair, readonly: boolean, releaseLocks: () => void) {
    this.db_path = dbPath;
    this.#session = session;
    this.#readonly = readonly;
    this.#releaseLocks = releaseLocks;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#session.close();
    } finally {
      this.#releaseLocks();
    }
  }

  #sessionPair = (): SqlitePair => this.#session;

  #lease = (): MirrorLease | null => this.#mirrorLease;

  #setMirrorLease = (lease: MirrorLease | null): void => {
    this.#mirrorLease = lease;
  };

  #readConfig = (): InstanceConfig | null => this.#config;

  #writeConfig = (config: InstanceConfig): void => {
    this.#config = config;
  };

  #cachedRegistryEntry = (key: string): RegistryJson | undefined => this.#registryCache.get(key);

  #cacheRegistry(key: string, parsed: RegistryJson): void {
    if (this.#registryCache.size >= 4) this.#registryCache.clear();
    this.#registryCache.set(key, parsed);
  }

  #subscribeCommit(listener: () => void): () => void {
    this.#commitListeners.add(listener);
    return () => {
      this.#commitListeners.delete(listener);
    };
  }

  #notifyCommit(): void {
    for (const listener of [...this.#commitListeners]) {
      try {
        listener();
      } catch (err) {
        writeStderrJsonLog("store_commit_listener_fault", { error: errorMessageOfCore(err) });
      }
    }
  }

  #beginInFlightTurn(): void {
    this.#inFlightTurns += 1;
  }

  #endInFlightTurn(): void {
    this.#inFlightTurns = Math.max(0, this.#inFlightTurns - 1);
    this.#notifyCommit();
  }

  #readInFlightTurns = (): number => this.#inFlightTurns;

  #fenced(): boolean {
    if (this.#mirrorFenced) return true;
    try {
      const row = this.#session.ro.get<{ mirror_fenced: number }>("SELECT mirror_fenced FROM runtime_meta WHERE id = 1");
      if (row !== null && row.mirror_fenced !== 0) this.#mirrorFenced = true;
    } catch (err) {
      if (!/no such (?:table|column)/i.test(errorMessageOfCore(err))) this.#mirrorFenced = true;
    }
    return this.#mirrorFenced;
  }

  #markMirrorFenced(): void {
    this.#mirrorFenced = true;
    if (this.#readonly) return;
    try {
      this.#session.rw.run("UPDATE runtime_meta SET mirror_fenced = 1 WHERE id = 1");
    } catch {
      return;
    }
  }

  [SEALED]() {
    return {
      session: () => this.#sessionPair(),
      mirrorLease: () => this.#lease(),
      setMirrorLease: (lease: MirrorLease | null) => this.#setMirrorLease(lease),
      readConfig: () => this.#readConfig(),
      writeConfig: (config: InstanceConfig) => this.#writeConfig(config),
      cachedRegistryEntry: (key: string) => this.#cachedRegistryEntry(key),
      cacheRegistry: (key: string, parsed: RegistryJson) => this.#cacheRegistry(key, parsed),
      subscribeCommit: (listener: () => void) => this.#subscribeCommit(listener),
      notifyCommit: () => this.#notifyCommit(),
      beginInFlightTurn: () => this.#beginInFlightTurn(),
      endInFlightTurn: () => this.#endInFlightTurn(),
      readInFlightTurns: () => this.#readInFlightTurns(),
      mirrorFenced: () => this.#fenced(),
      markMirrorFenced: () => this.#markMirrorFenced(),
    };
  }
}

const sealed = (store: EngineStore) => {
  if (store instanceof SealedEngineStore) return store[SEALED]();
  failCore(DiagCode.E_SCHEMA_DRIFT, "engine store was not opened by openEngineStore", "engine");
};

export const mirrorFenced = (store: EngineStore): boolean => sealed(store).mirrorFenced();

export const markMirrorFenced = (store: EngineStore): void => sealed(store).markMirrorFenced();

export const readStoreConfig = (store: EngineStore): InstanceConfig | null => sealed(store).readConfig();

export const writeStoreConfig = (store: EngineStore, config: InstanceConfig): void => sealed(store).writeConfig(config);

export function assertMirrorNotFenced(store: EngineStore): void {
  assertMirrorNotFencedCore(mirrorFenced(store));
}

export function mirrorSyncEnabledForStore(store: EngineStore): boolean {
  assertMirrorNotFencedCore(mirrorFenced(store));
  try {
    const row = sealed(store)
      .session()
      .ro.get<{ instance_config_json: string }>("SELECT instance_config_json FROM runtime_meta WHERE id = 1");
    if (row === null) failCore(DiagCode.E_MIRROR_FENCED, "runtime_meta uninitialized", "engine");
    return parseRuntimeInstanceConfigCore(row.instance_config_json).mirror_sync;
  } catch (err) {
    markMirrorFenced(store);
    failCore(
      DiagCode.E_MIRROR_FENCED,
      `instance config unreadable (${errorMessageOfCore(err)}); mirror_sync is unverifiable, refusing to write`,
      "engine",
    );
  }
}

function assertMirrorWriteGate(store: EngineStore): void {
  const fenced = mirrorFenced(store);
  assertMirrorNotFencedCore(fenced);
  if (sealed(store).mirrorLease() !== null) return;
  const mirrorSync = mirrorSyncEnabledForStore(store);
  if (mirrorSync) markMirrorFenced(store);
  assertMirrorWriteGateCore(fenced, mirrorSync, false);
}

export const armMirrorWriteLease = (store: EngineStore, lease: MirrorLease): void => sealed(store).setMirrorLease(lease);

export const disarmMirrorWriteLease = (store: EngineStore): void => sealed(store).setMirrorLease(null);

export function countRows(db: SqliteSession, sql: string, params: readonly SqlScalar[] = []): number {
  return db.get<{ readonly cnt: number }>(sql, params)?.cnt ?? 0;
}

export const readWriteSeq = (store: EngineStore): number =>
  sealed(store).session().ro.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;

export function bumpMutationSeq(db: SqliteSession, kind: "meta" | "state"): number {
  if (kind === "meta") {
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
  }
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1, commit_seq = commit_seq + 1 WHERE id = 1");
  return db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
}

export function activeRegistryJson(db: SqliteSession): string | null {
  const row = db.get<{ readonly registry_json: string | null }>(
    "SELECT b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row?.registry_json ?? null;
}

const runWriteTxn = <T>(store: EngineStore, gate: (store: EngineStore) => void, fn: (db: SqliteSession) => T): T => {
  gate(store);
  const session = sealed(store).session();
  const result = session.rw.transaction(() => fn(session.rw));
  sealed(store).notifyCommit();
  return result;
};

export const inImmediateTxn = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T => runWriteTxn(store, assertMirrorWriteGate, fn);

export function inMetaBumpedTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  return inImmediateTxn(store, (db) => {
    const result = fn(db);
    bumpMutationSeq(db, "meta");
    return result;
  });
}

export function bumpedMutation<T>(store: EngineStore, fn: (db: SqliteSession) => { readonly changes: number; readonly value: T }): T {
  return inImmediateTxn(store, (db) => {
    const { changes, value } = fn(db);
    if (changes > 0) bumpMutationSeq(db, "meta");
    return value;
  });
}

export function bumpedCount(store: EngineStore, fn: (db: SqliteSession) => number): number {
  return inImmediateTxn(store, (db) => {
    const changes = fn(db);
    if (changes > 0) bumpMutationSeq(db, "meta");
    return changes;
  });
}

export function withStoreDb<T>(store: EngineStore, mode: "ro" | "rw" | "immediate", fn: (db: SqliteSession) => T): T {
  if (mode === "immediate") return inImmediateTxn(store, fn);
  const session = sealed(store).session();
  return fn(mode === "ro" ? session.ro : session.rw);
}

export const inBootTxn = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T =>
  runWriteTxn(store, (s) => assertMirrorNotFencedCore(mirrorFenced(s)), fn);

export const withReadonlyViewDb = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T => fn(sealed(store).session().ro);

export const subscribeStoreCommit = (store: EngineStore, listener: () => void): (() => void) => sealed(store).subscribeCommit(listener);

export const beginInFlightTurn = (store: EngineStore): void => sealed(store).beginInFlightTurn();

export const endInFlightTurn = (store: EngineStore): void => sealed(store).endInFlightTurn();

export const readInFlightTurnCount = (store: EngineStore): number => sealed(store).readInFlightTurns();

export const disableWalAutocheckpoint = (store: EngineStore): void => sealed(store).session().rw.exec("PRAGMA wal_autocheckpoint = 0");

export function inReadTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  const db = sealed(store).session().ro;
  db.exec("BEGIN");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      void 0;
    }
    throw err;
  }
}

export const createSealedEngineStore = (dbPath: string, session: SqlitePair, readonly: boolean, releaseLocks: () => void): EngineStore =>
  new SealedEngineStore(dbPath, session, readonly, releaseLocks);

export function readRuntimeMeta(store: EngineStore): RuntimeMetaRow {
  const row = withStoreDb(store, "ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) failCore(DiagCode.E_SCHEMA_DRIFT, "runtime_meta uninitialized", "engine");
  return {
    id: 1,
    instance_id: row.instance_id,
    write_seq: row.write_seq,
    commit_seq: row.commit_seq,
    active_bundle_sha: row.active_bundle_sha,
    verified_bundle_sha: row.verified_bundle_sha,
    instance_config_json: row.instance_config_json,
    mirror_epoch: row.mirror_epoch,
    mirror_gen: row.mirror_gen,
    heartbeat_ts: row.heartbeat_ts,
  };
}

export function readAppliedBundle(store: EngineStore, bundleSha: string): BundleRow | null {
  const row = withStoreDb(store, "ro", (db) => db.get<BundleRow>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?", [bundleSha]));
  return row === null
    ? null
    : {
        bundle_sha256: row.bundle_sha256,
        registry_json: row.registry_json,
        contracts_dts: row.contracts_dts,
        artifacts_zst: row.artifacts_zst,
        created_at: row.created_at,
      };
}

export const readInstanceConfig = (store: EngineStore): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export const readStoreCommitSeq = (store: EngineStore): number => readRuntimeMeta(store).commit_seq;

export function parseStagedRegistryJson(rawJson: string, expectedBundleSha: string): RegistryJson {
  const registry = parseRegistryJsonCore(rawJson);
  if (registry.bundle_sha256 !== expectedBundleSha)
    failCore(DiagCode.E_SCHEMA_DRIFT, `bundle sha mismatch for ${expectedBundleSha}`, "engine");
  return registry;
}

export function cachedRegistry(store: EngineStore, registryJson: string | null, expectedBundleSha?: string | null): RegistryJson | null {
  if (registryJson === null) return null;
  const cacheKey = sha256Hex(registryJson);
  const hit = sealed(store).cachedRegistryEntry(cacheKey);
  const parsed = hit ?? parseRegistryJsonCore(registryJson);
  if (expectedBundleSha !== undefined && expectedBundleSha !== null && parsed.bundle_sha256 !== expectedBundleSha)
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `registry bundle sha mismatch: registry declares ${parsed.bundle_sha256}, active bundle is ${expectedBundleSha}`,
      "engine",
    );
  if (hit === undefined) sealed(store).cacheRegistry(cacheKey, parsed);
  return parsed;
}
