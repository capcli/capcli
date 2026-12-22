import { type BundleRow, type CellRepairResult, type EngineStoreHandle, FROZEN_LIMITS } from "@capcli/protocol";
import type { FullCutoverCommitInput, InstanceConfig, IsolationLevel, RegistryJson } from "@capcli/protocol";
import { type JcsObject, type RuntimeEnv, type RuntimeMetaRow, canonicalizeJcs, createCapcliError } from "@capcli/protocol";
import { extractPartitionKeyFromPayload, isJcsObject, isPlainObject, parseJcs, parseSignalTarget } from "@capcli/protocol";
import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "./bundle-archive.adapter.js";
import { deriveEd25519PublicKeyAdapter, normalizeEd25519PublicKeyAdapter, sha256BytesAdapter } from "./crypto.adapter.js";
import { sha256HexAdapter, verifyEd25519SyncAdapter } from "./crypto.adapter.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { readOptionalFileTextAdapter, writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { detectIsolationLevelAdapter } from "./isolation.adapter.js";
import { parseEngineRegistryCore, parseRegistryJsonCore } from "./registry.core.js";
import { nowMsAdapter, stderrLogAdapter } from "./runtime.adapter.js";
import { commitCutoverFullAtomicRaw, execSqliteDdl, readAppliedBundle, readRuntimeMeta } from "./sqlite-meta.wire.js";
import { repairQuarantinedCellDb, seedRuntimeMeta } from "./sqlite-meta.wire.js";
import { applyBootPragmasAdapter, applyFreshSchemaAdapter, applyMigrationStepAdapter } from "./sqlite-pool.adapter.js";
import { disableWalAutocheckpointAdapter, openEngineDbAdapter, readBootPragmasAdapter } from "./sqlite-pool.adapter.js";
import { readSchemaStateAdapter, vacuumIntoFileAdapter, withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { assertBootPragmaCore, assertEnvMatchCore, assertSafeDbPathCore, assertSchemaFingerprintCore } from "./store.core.js";
import { buildCellIndexDdlCore, buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "./store.core.js";
import { deriveStateDirFromDbPathCore, planMigrationCore } from "./store.core.js";
import type { MigrationStepCore } from "./store.types.js";
import { readVaultEnvAdapter } from "./vault.adapter.js";
interface BackfillSignalRow {
  readonly id: string;
  readonly target: string;
  readonly target_cell: string | null;
  readonly payload_ref: string;
}
const backfillPartitionKey = (row: BackfillSignalRow, registry: EngineRegistry | null): string | null => {
  const parsed = parseSignalTarget(row.target);
  const cellId = row.target_cell ?? (parsed.kind === "cell" ? parsed.cellId : null);
  if (cellId === null) return null;
  const conc = registry?.cells[cellId]?.concurrency;
  if (conc?.mode === "singleton" || conc?.mode === "stateless") return `_${conc.mode}`;
  if (parsed.kind === "cell" && parsed.partitionKey !== undefined) return parsed.partitionKey;
  if (conc?.mode !== "partitioned") return null;
  try {
    const payload = parseJcs(row.payload_ref);
    return isJcsObject(payload) ? (extractPartitionKeyFromPayload(conc, payload) ?? null) : null;
  } catch {
    return null;
  }
};
const withPartitionBackfill = (handle: EngineStoreHandle, step: MigrationStepCore): MigrationStepCore => {
  if (step.fromVersion !== 1) return step;
  let registry: EngineRegistry | null = null;
  try {
    registry = readActiveRegistry(handle);
  } catch {
    registry = null;
  }
  const rows = withEngineDbAdapter(handle, "ro", (db) =>
    db.all<BackfillSignalRow>(
      "SELECT id, target, target_cell, payload_ref FROM signals WHERE status IN ('queued','leased') ORDER BY id LIMIT 100000",
    ),
  );
  const updates = rows.flatMap((row) => {
    const key = backfillPartitionKey(row, registry);
    return key === null ? [] : [{ sql: "UPDATE signals SET partition_key = ? WHERE id = ?", params: [key, row.id] as const }];
  });
  return { ...step, updates };
};
export function openEngineStore(dbPath: string): EngineStoreHandle {
  const safePath = assertSafeDbPathCore(dbPath);
  const handle = openEngineDbAdapter(safePath);
  try {
    const plan = planMigrationCore(readSchemaStateAdapter(handle), FROZEN_LIMITS.DB_SCHEMA_VERSION);
    applyBootPragmasAdapter(handle);
    if (plan.kind === "fresh") {
      applyFreshSchemaAdapter(handle, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], plan.toVersion);
    } else if (plan.kind === "migrate") {
      const dir = deriveStateDirFromDbPathCore(safePath);
      vacuumIntoFileAdapter(handle, dir, `${dir}/pre-migration-v${plan.fromVersion}-to-v${plan.toVersion}-${nowMsAdapter()}.db`);
      for (const step of plan.steps) applyMigrationStepAdapter(handle, withPartitionBackfill(handle, step));
    }
    const pragmas = readBootPragmasAdapter(handle);
    assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, FROZEN_LIMITS.DB_SCHEMA_VERSION);
    assertSchemaFingerprintCore(readSchemaStateAdapter(handle).schemaSql, sha256HexAdapter);
    return handle;
  } catch (err) {
    handle.close();
    throw err;
  }
}
export function reconcileCellIndexes(
  store: EngineStoreHandle,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256HexAdapter, maxIndexes);
  execSqliteDdl(store, statements);
  return statements;
}

export function repairQuarantinedCell(
  store: EngineStoreHandle,
  scopeKey: string,
  cellTarget: string,
  dropPoison: boolean,
): CellRepairResult {
  const registry = readActiveRegistry(store);
  return repairQuarantinedCellDb(store, scopeKey, cellTarget, dropPoison, (cellId: string) => registry?.cells[cellId]?.concurrency.mode);
}

export const readActiveRegistry = (store: EngineStoreHandle): EngineRegistry | null => {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null;
};

export const readActiveRegistryJson = (store: EngineStoreHandle): RegistryJson | null => {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryJsonCore(bundle.registry_json) : null;
};

export const initRuntimeMeta = (store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void =>
  seedRuntimeMeta(store, instanceId, instanceConfigJson, nowMsAdapter());

export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMeta(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null };
}

export function readActiveState(store: EngineStoreHandle): {
  readonly meta: RuntimeMetaRow;
  readonly bundle: BundleRow | null;
  readonly registry: EngineRegistry | null;
} {
  const { meta, bundle } = readActiveBundle(store);
  return { meta, bundle, registry: bundle !== null ? parseEngineRegistryCore(bundle.registry_json) : null };
}

export const readInstanceConfig = (store: EngineStoreHandle): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export const assertEnvMatch = (store: EngineStoreHandle, requestedEnv?: RuntimeEnv): RuntimeEnv =>
  assertEnvMatchCore(readInstanceConfig(store).env, requestedEnv);

export const disableWalAutocheckpoint = (store: EngineStoreHandle): void => disableWalAutocheckpointAdapter(store);

export function commitCutoverFullAtomic(store: EngineStoreHandle, input: FullCutoverCommitInput): void {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expectedBaseSha) {
    throw createCapcliError("E_CAS_DRIFT", `cutover base ${activeSha ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
  }
  for (const cellId of Object.keys(input.cellIndexes).sort()) {
    const specs = input.cellIndexes[cellId];
    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, input.maxIndexes);
  }
  const start = nowMsAdapter();
  try {
    commitCutoverFullAtomicRaw(store, input);
  } finally {
    const elapsed = nowMsAdapter() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLogAdapter("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}
const sigFail = (msg: string): never => {
  throw createCapcliError("E_SCHEMA_DRIFT", `bundle signature: ${msg}`, "engine");
};
const sigStr = (obj: JcsObject, key: string): string =>
  typeof obj[key] === "string" && obj[key].length > 0 ? obj[key] : sigFail(`missing ${key}`);
function bundleTrustAnchor(store: EngineStoreHandle): string {
  const pinned = readVaultEnvAdapter("CAPCLI_BUNDLE_PUBKEY");
  if (pinned !== undefined && pinned.length > 0) return normalizeEd25519PublicKeyAdapter(pinned);
  const keyPath =
    readVaultEnvAdapter("CAPCLI_BUNDLE_SIGNING_KEY") ?? `${deriveStateDirFromDbPathCore(store.dbPath)}/private/keys/bundle-signing.key`;
  const pem = readOptionalFileTextAdapter(keyPath);
  return pem === null
    ? sigFail("no pinned bundle public key for hydrate verification")
    : deriveEd25519PublicKeyAdapter(pem).publicKeyBase64;
}
function signedFileMap(manifest: JcsObject): ReadonlyMap<string, { readonly sha256: string; readonly size: number }> {
  const entries = manifest["files"];
  if (!Array.isArray(entries)) throw sigFail("manifest files must be array");
  const signed = new Map<string, { readonly sha256: string; readonly size: number }>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) sigFail("manifest file entry must be object");
    const path = sigStr(entry, "path");
    const size = entry["size"];
    if (path === "bundle.sig.json" || signed.has(path) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      sigFail(`manifest file path/size invalid: ${path}`);
    signed.set(path, { sha256: sigStr(entry, "sha256"), size });
  }
  return signed;
}
function assertSignedFiles(manifest: JcsObject, files: ReadonlyMap<string, Uint8Array>): void {
  const signed = signedFileMap(manifest);
  for (const required of ["registry.json", "contracts.d.ts", "vault_refs.json"])
    if (!signed.has(required)) sigFail(`signed file missing from manifest: ${required}`);
  if (signed.size !== files.size - 1) sigFail("manifest file set does not match hydrated artifacts");
  for (const [path, meta] of signed) {
    const bytes = files.get(path);
    if (bytes === undefined || bytes.byteLength !== meta.size || sha256BytesAdapter(bytes) !== meta.sha256)
      sigFail(`signed file content mismatch: ${path}`);
  }
}
function parseBundleSig(sigBytes: Uint8Array): JcsObject {
  let raw: ReturnType<typeof parseJcs>;
  try {
    raw = parseJcs(new TextDecoder("utf-8", { fatal: true }).decode(sigBytes));
  } catch {
    return sigFail("bundle.sig.json is not valid JSON");
  }
  if (!isPlainObject(raw) || raw["version"] !== 2) return sigFail("bundle.sig.json version must be 2");
  return raw;
}
function verifyHydratedArtifacts(store: EngineStoreHandle, bundle: BundleRow, files: ReadonlyMap<string, Uint8Array>): void {
  const sigBytes = files.get("bundle.sig.json");
  if (sigBytes === undefined) {
    if (readVaultEnvAdapter("CAPCLI_ALLOW_UNSIGNED_BUNDLE") !== "1")
      sigFail("unsigned bundle rejected on hydrate; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept legacy unsigned artifacts");
    stderrLogAdapter("bundle_unsigned_accepted", { bundle_sha256: bundle.bundle_sha256 });
    return;
  }
  const raw = parseBundleSig(sigBytes);
  const manifest = raw["manifest"];
  if (!isPlainObject(manifest)) throw sigFail("bundle.sig.json manifest must be object");
  const anchor = bundleTrustAnchor(store);
  if (normalizeEd25519PublicKeyAdapter(sigStr(raw, "public_key")) !== anchor) sigFail("bundle signed by unpinned key");
  if (!verifyEd25519SyncAdapter(anchor, canonicalizeJcs(manifest), sigStr(raw, "signature"))) sigFail("Ed25519 signature invalid");
  const enc = new TextEncoder();
  const hashes: readonly (readonly [string, string])[] = [
    ["bundle_sha256", bundle.bundle_sha256],
    ["registry_sha256", sha256BytesAdapter(enc.encode(bundle.registry_json))],
    ["contracts_sha256", sha256BytesAdapter(enc.encode(bundle.contracts_dts))],
  ];
  for (const [key, expected] of hashes) if (sigStr(manifest, key) !== expected) sigFail(`${key} mismatch`);
  assertSignedFiles(manifest, files);
}

export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundle(store, bundleSha);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `bundle ${bundleSha} not found in capcli.db`, "engine");
  const unpacked = unpackBundleZstAdapter(bundle.artifacts_zst, destDir);
  verifyHydratedArtifacts(store, bundle, new Map(unpacked.files.map((f) => [f.filePath.slice(unpacked.root.length + 1), f.bytes])));
  for (const file of unpacked.files) writeFileAtomicAdapter(file.filePath, file.bytes, { mode: 0o600 });
  return unpacked.root;
}

export const detectStoreIsolation = (dbPath: string): IsolationLevel => detectIsolationLevelAdapter(dbPath);

export const compressBundleCells = (cellJsFiles: Readonly<Record<string, Uint8Array>>): Uint8Array =>
  compressBytesMapZstAdapter(cellJsFiles);
