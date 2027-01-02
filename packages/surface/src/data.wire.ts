import {
  type EngineStore,
  createBackupSnapshot,
  getBlob,
  putBlob,
  readActiveRegistry,
  readInstanceConfig,
  reconcileAmbiguousIoRow,
  repairQuarantinedCell,
  restoreFromSnapshot,
} from "@capcli/engine";
import { type SignedStagedBundle, loadStagedBundle, resolveBundleTrust, verifyBundleFiles } from "@capcli/governance";
import {
  BUNDLE_FILE_RE,
  DEFAULT_SYSTEM_BLOBS,
  type DataCommandOptions,
  type DataSubcommand,
  DiagCode,
  FROZEN_LIMITS,
  type RuntimeEnv,
  type SnapshotBackupResult,
  type SystemBlobConfig,
  type VerbResult,
  assertBlobMimeMatches,
  assertSafeId,
  assertSafeRelativePath,
  assertSha256Hex,
  assertStrictJcs,
  cmpLex,
  contractFail,
  decodeUtf8,
  findDiagnosticCode,
  guardCallCore,
  isEnoent,
  isJcsObject,
  normalizeIoReplyCore,
  objectEntries,
  parseJcs,
  parseJsonValue,
  reqStr,
} from "@capcli/protocol";
import {
  encodeBase64,
  fileExists,
  joinPath,
  lstat,
  nowMs,
  readBlobSource,
  readDirEntries,
  readFileBytes,
  removeTree,
  resolvePath,
  sha256Bytes,
  unlinkFile,
  walkArchiveEntries,
  wrapFsErr,
  writeAtomicBytes,
  writeBinaryFile,
} from "@capcli/runtime";
import { writeBundleFiles } from "./assets.wire.js";
import { createS3Deps, resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
import { fail, verbOk } from "./policy.core.js";
import { createSurfaceBusClient, resolveScopedPermit } from "./rpc.wire.js";
import type { SurfaceContext } from "./surface.types.js";

const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;

const dataOk = (
  data: VerbResult["data"],
  next_command: string,
  extra: { readonly state_modified?: boolean | undefined; readonly client_files?: VerbResult["client_files"] } = {},
): VerbResult => verbOk("data", data, next_command, extra);

const backupTempSnap = (snap: SnapshotBackupResult, safeOutDir: string): { readonly relOut: string; readonly b64: string } => {
  try {
    const bytes = readFileBytes(snap.file_path);
    if (bytes.byteLength > MAX_INLINE_RPC_BYTES) {
      fail(DiagCode.E_EGRESS_OVERFLOW, `snapshot ${bytes.byteLength} bytes exceeds inline RPC limit; backup locally or via mirror`, {
        culprit: "engine",
        measured: bytes.byteLength,
        ceiling: MAX_INLINE_RPC_BYTES,
      });
    }
    return { relOut: `${safeOutDir}/${snap.snapshot_id}.db`, b64: encodeBase64(bytes) };
  } finally {
    unlinkFile(snap.file_path);
  }
};

function runDataBackupVerb(store: EngineStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): VerbResult {
  const outDir = target.length > 0 ? target : `${ctx.stateDir}/private/snapshots`;
  const safeOutDir = ctx.mode === "remote" ? assertSafeRelativePath(outDir) : outDir;
  if (opts.dry_run) return dataOk({ dry_run: true, out_dir: safeOutDir }, "capcli data backup");
  const snap = createBackupSnapshot(store, ctx.mode === "remote" ? `${ctx.stateDir}/private/snapshots` : safeOutDir, nowMs());
  if (ctx.mode === "remote") {
    const { relOut, b64 } = backupTempSnap(snap, safeOutDir);
    return dataOk({ snapshot_id: snap.snapshot_id, file_path: relOut }, "capcli status", { client_files: { [relOut]: b64 } });
  }
  return dataOk({ snapshot_id: snap.snapshot_id, file_path: snap.file_path }, "capcli status");
}

async function runDataRestoreVerb(store: EngineStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): Promise<VerbResult> {
  if (!opts.dry_run && !opts.confirm) fail(DiagCode.E_NEEDS_INPUT, "data restore requires --dry-run or --confirm");
  const snapPath =
    !fileExists(target) && !target.includes("/") && !target.endsWith(".db")
      ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
      : target;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, undefined);
  if (opts.dry_run) {
    if (!fileExists(snapPath)) fail(DiagCode.E_CONTRACT_VIOLATION, `snapshot ${target} not found at ${snapPath}`, { culprit: "caller" });
    return dataOk({ dry_run: true, snapshot: target, snapshot_path: snapPath }, `capcli data restore ${target} --confirm`);
  }
  if (ctx.endpoint !== undefined) fail(DiagCode.E_CONTRACT_VIOLATION, "stop daemon with capcli down before restore");
  store.close();
  await restoreFromSnapshot(
    store.dbPath,
    snapPath,
    nowMs(),
    mirrorUri !== undefined ? { config: { uri: mirrorUri }, s3: createS3Deps() } : undefined,
  );
  return dataOk({ restored: target }, "capcli up", { state_modified: true });
}

interface DataBlobVerbInput {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly scopeKey: string;
  readonly target: string;
  readonly opts: DataCommandOptions;
}

function runDataBlobPutVerb({ store, ctx, scopeKey, target, opts }: DataBlobVerbInput): VerbResult {
  if (ctx.mode === "remote" && !opts.dry_run) fail(DiagCode.E_CONTRACT_VIOLATION, "remote blob-put must use control endpoint");
  const bytes = readBlobSource(ctx.workspaceDir, target, { excludePrefixes: [".capcli"] });
  if (opts.dry_run) return dataOk({ dry_run: true, sha256: sha256Bytes(bytes), bytes: bytes.byteLength }, "capcli data blob-put <file>");
  const sha256 = uploadWorkspaceBlob(store, scopeKey, bytes, opts.mime ?? "application/octet-stream");
  return dataOk({ sha256 }, "capcli status", { state_modified: true });
}

function runDataBlobGetVerb({ store, ctx, scopeKey, target, opts }: DataBlobVerbInput): VerbResult {
  if (opts.out === undefined && !opts.dry_run)
    fail(DiagCode.E_NEEDS_INPUT, "missing --out <file> for data blob-get; usage: capcli data blob-get <sha256> --out <file>", {
      culprit: "caller",
      next_command: "capcli data blob-get <sha256> --out <file>",
    });
  const policy = readWorkspaceBlobPolicy(store);
  const blob = getBlob(store, scopeKey, target, policy.strict_blob_isolation);
  if (blob === null) fail(DiagCode.E_CONTRACT_VIOLATION, `blob ${target} not found`);
  if (opts.dry_run)
    return dataOk({ dry_run: true, sha256: blob.sha256, bytes: blob.bytes.byteLength }, "capcli data blob-get <sha256> --out <file>");
  if (ctx.mode === "remote" && blob.bytes.byteLength > MAX_INLINE_RPC_BYTES) {
    fail(DiagCode.E_EGRESS_OVERFLOW, `blob ${blob.bytes.byteLength} bytes exceeds inline RPC limit`, {
      culprit: "caller",
      measured: blob.bytes.byteLength,
      ceiling: MAX_INLINE_RPC_BYTES,
    });
  }
  const outPath = ctx.mode === "remote" ? assertSafeRelativePath(opts.out ?? "") : (opts.out ?? "");
  const client_files = ctx.mode === "remote" ? { [outPath]: encodeBase64(blob.bytes) } : undefined;
  if (ctx.mode !== "remote") writeBinaryFile(outPath, blob.bytes);
  return dataOk({ sha256: blob.sha256, out: outPath }, "capcli status", { client_files });
}

type RepairTargetKind = "cell" | "provider" | "ambiguous";

function repairTargetKind(store: EngineStore, target: string): RepairTargetKind {
  if (target.includes(":") || target.includes(".")) return "cell";
  const registry = readActiveRegistry(store);
  const isCell = registry?.cells[target] !== undefined;
  const isExternalProvider = Object.keys(registry?.external_views ?? {}).some((id) => id.startsWith(`${target}.`));
  let isInstanceServer = false;
  try {
    isInstanceServer = readInstanceConfig(store).servers.some((server) => server.id === target);
  } catch {
    isInstanceServer = false;
  }
  if (isCell && (isExternalProvider || isInstanceServer)) return "ambiguous";
  return isExternalProvider || isInstanceServer ? "provider" : "cell";
}

async function runDataRepairVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: DataCommandOptions,
): Promise<VerbResult> {
  const kind = repairTargetKind(store, target);
  if (kind === "ambiguous")
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `data repair target ${target} is ambiguous: cell ${target} and view provider ${target} share the bare data-repair namespace; repair the cell via ${target}:<partition_key>; provider repair requires renaming the cell or the provider and re-applying`,
      { culprit: "caller", next_command: `capcli data repair ${target}:<partition_key> --confirm` },
    );
  if (kind === "provider") {
    const repairReq = { provider: target, ...(opts.drop_poison ? { drop_poison: true } : {}) };
    const result =
      ctx.supervisor !== undefined ? await ctx.supervisor.repair(repairReq) : await createSurfaceBusClient(ctx.stateDir).repair(repairReq);
    return dataOk({ provider: target, ...result }, "capcli status --caps", { state_modified: true });
  }
  if (!opts.confirm) fail(DiagCode.E_NEEDS_INPUT, "data repair requires --confirm");
  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.drop_poison), nowMs());
  return dataOk({ cell_type: repaired.cell_type, partition_key: repaired.partition_key }, "capcli status", { state_modified: true });
}

async function runDataReconcileIoVerb(store: EngineStore, target: string, opts: DataCommandOptions): Promise<VerbResult> {
  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
  const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
  const input =
    (opts.resolution ?? "ok") === "ok"
      ? ({ io_id: target, resolution: "ok", ...(payload !== undefined ? { payload } : {}) } as const)
      : ({ io_id: target, resolution: "fail", ...(errCode !== undefined ? { error_code: errCode } : {}) } as const);
  const reply = normalizeIoReplyCore(
    input.resolution === "ok",
    input.resolution === "ok" ? assertStrictJcs(input.payload ?? null) : undefined,
    input.resolution === "fail" ? (input.error_code ?? DiagCode.E_IO_UPSTREAM) : undefined,
    undefined,
    input.io_id,
  );
  const reconciled = await reconcileAmbiguousIoRow(store, input, reply, nowMs());
  if (!reconciled)
    fail(DiagCode.E_CONTRACT_VIOLATION, `ambiguous io ${JSON.stringify(target)} not found; run capcli inspect ambiguous`, {
      culprit: "caller",
      next_command: "capcli inspect ambiguous",
    });
  return dataOk({ io_id: target, reconciled: true }, "capcli status", { state_modified: true });
}

export async function runDataVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: DataCommandOptions,
): Promise<VerbResult> {
  const { auth, scopeKey } = resolveScopedPermit(store, ctx, opts);
  if (sub === "blob-put") return runDataBlobPutVerb({ store, ctx, scopeKey, target, opts });
  if (sub === "blob-get") return runDataBlobGetVerb({ store, ctx, scopeKey, target, opts });
  if (auth.principal !== "human") fail(DiagCode.E_SCOPE_DENIED, `data ${sub} requires human principal`);
  const rootOnly =
    (sub: string, run: () => Promise<VerbResult> | VerbResult): (() => Promise<VerbResult> | VerbResult) =>
    () => {
      if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, `data ${sub} requires root scope`);
      return run();
    };
  const handlers: Readonly<Record<Exclude<DataSubcommand, "blob-put" | "blob-get">, () => Promise<VerbResult> | VerbResult>> = {
    backup: rootOnly("backup", () => runDataBackupVerb(store, ctx, target, opts)),
    restore: rootOnly("restore", () => runDataRestoreVerb(store, ctx, target, opts)),
    repair: () => runDataRepairVerb(store, ctx, scopeKey, target, opts),
    "reconcile-io": () => {
      if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "reconcile-io requires root scope");
      if (!opts.confirm) fail(DiagCode.E_NEEDS_INPUT, "data reconcile-io requires --confirm");
      return runDataReconcileIoVerb(store, target, opts);
    },
  };
  return handlers[sub]();
}

export function readWorkspaceBlobPolicy(store: EngineStore): SystemBlobConfig {
  return readActiveRegistry(store)?.blobs ?? DEFAULT_SYSTEM_BLOBS;
}

export function uploadWorkspaceBlob(store: EngineStore, scopeKey: string, bytes: Uint8Array, mime = "application/octet-stream"): string {
  assertBlobMimeMatches(bytes, mime);
  const policy = readWorkspaceBlobPolicy(store);
  return putBlob({
    store,
    bytes,
    mime,
    allowedMime: policy.allowed_mime,
    maxBytes: policy.max_upload_bytes,
    ref: { scope_key: scopeKey, ref_kind: "workspace_upload", ref_id: "workspace" },
    nowMs: nowMs(),
  });
}

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFiles(outDir, bundleFiles);
}

export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key)) contractFail(`disallowed bundle file ${key}`);
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array)) contractFail(`invalid bundle bytes for ${key}`);
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    contractFail("bundle missing registry.json or contracts.d.ts");
  }
  return keys;
}

const readBundleCandidate = (bundlesDir: string, dirName: string): string | null => {
  let sha: string;
  try {
    sha = assertSha256Hex(dirName);
  } catch {
    return null;
  }
  const regPath = joinPath(bundlesDir, dirName, "registry.json");
  try {
    return lstat(regPath).isFile ? sha : null;
  } catch (err) {
    if (!isEnoent(err))
      throw wrapFsErr(err instanceof Error ? err : null, regPath, {
        missingCode: DiagCode.E_NEEDS_INPUT,
        missingMessage: `bundle file missing: ${regPath}`,
      });
    return null;
  }
};

export function readLatestBundleSha(bundlesDir: string): string | null {
  let items: ReturnType<typeof readDirEntries>;
  try {
    items = readDirEntries(bundlesDir);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw wrapFsErr(err instanceof Error ? err : null, bundlesDir, {
      missingCode: DiagCode.E_NEEDS_INPUT,
      missingMessage: `bundle file missing: ${bundlesDir}`,
    });
  }
  const candidates: string[] = [];
  for (const entry of items) {
    if (!entry.isDirectory) continue;
    const hit = readBundleCandidate(bundlesDir, entry.name);
    if (hit !== null) candidates.push(hit);
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

const EXPORTED_BUNDLE_ENTRIES: readonly string[] = Object.freeze([
  "registry.json",
  "contracts.d.ts",
  "bundle.sig.json",
  "vault_refs.json",
  "cells",
  "views",
]);

const TOP_LEVEL_BUNDLE_FILES: readonly string[] = Object.freeze(["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json"]);

const isExportedBundleFilePath = (path: string, isValidEntry: (name: string) => boolean): boolean => {
  if (TOP_LEVEL_BUNDLE_FILES.includes(path)) return true;
  const slash = path.indexOf("/");
  if (slash < 0) return false;
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (name.includes("/")) return false;
  if (dir === "cells") return name.endsWith(".js") && isValidEntry(name);
  if (dir === "views") return name.endsWith(".sql") && isValidEntry(name);
  return false;
};

interface ExportedBundleBytes {
  readonly rootReal: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}

const guardBundleDir = <T>(bundleDir: string, fn: () => T): T =>
  guardCallCore(fn, (err) =>
    wrapFsErr(err, bundleDir, { missingCode: DiagCode.E_NEEDS_INPUT, missingMessage: `bundle file missing: ${bundleDir}` }),
  );

export function readExportedBundleBytes(bundleDir: string, isValidEntry: (name: string) => boolean): ExportedBundleBytes {
  return guardBundleDir(bundleDir, () => {
    if (!lstat(bundleDir).isDirectory) fail(DiagCode.E_CONTRACT_VIOLATION, `bundle dir invalid: ${bundleDir}`, { culprit: "caller" });
    const rootReal = resolvePath(bundleDir);
    for (const entry of readDirEntries(rootReal)) {
      if (!EXPORTED_BUNDLE_ENTRIES.includes(entry.name)) {
        fail(DiagCode.E_CONTRACT_VIOLATION, `unexpected bundle entry: ${entry.name}`, { culprit: "caller" });
      }
    }
    const files: Record<string, Uint8Array> = {};
    for (const entry of walkArchiveEntries(rootReal)) {
      if (!isExportedBundleFilePath(entry.path, isValidEntry)) {
        fail(DiagCode.E_CONTRACT_VIOLATION, `disallowed bundle entry ${entry.path}`, { culprit: "caller" });
      }
      files[entry.path] = entry.bytes;
    }
    return { rootReal, files };
  });
}

const readRequiredBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string, rootReal: string): Uint8Array => {
  const bytes = files[name];
  if (bytes !== undefined) return bytes;
  fail(DiagCode.E_NEEDS_INPUT, `bundle missing ${name} in ${rootReal}`, { culprit: "caller" });
};

export function readExportedBundleDir(
  bundleDir: string,
  isValidEntry: (name: string) => boolean,
  opts: { readonly stateDir: string; readonly runtimeEnv: RuntimeEnv },
): SignedStagedBundle {
  return guardBundleDir(bundleDir, () => {
    const { rootReal, files } = readExportedBundleBytes(bundleDir, isValidEntry);
    const registryBytes = readRequiredBundleFile(files, "registry.json", rootReal);
    readRequiredBundleFile(files, "contracts.d.ts", rootReal);
    const registryHead = parseJsonValue(decodeUtf8(registryBytes));
    if (!isJcsObject(registryHead)) fail(DiagCode.E_CONTRACT_VIOLATION, "registry.json must be an object", { culprit: "caller" });
    const bundleSha = assertSha256Hex(reqStr(registryHead, "bundle_sha256"));
    const sigBytes = files["bundle.sig.json"];
    verifyBundleFiles(
      { bundle_sha256: bundleSha, files, sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes) },
      resolveBundleTrust(opts.stateDir, "apply", opts.runtimeEnv),
    );
    const stagingBundlesDir = joinPath(opts.stateDir, "private", "export-staging");
    const stagingDir = joinPath(stagingBundlesDir, bundleSha);
    removeTree(stagingDir);
    for (const [path, bytes] of objectEntries(files)) {
      writeAtomicBytes(joinPath(stagingDir, path), bytes, { mode: 0o644, dirMode: 0o755 });
    }
    return loadStagedBundle(stagingBundlesDir, bundleSha, opts.runtimeEnv);
  });
}
