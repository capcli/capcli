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
import {
  DEFAULT_SYSTEM_BLOBS,
  type DataCommandOptions,
  type DataSubcommand,
  DiagCode,
  FROZEN_LIMITS,
  type SnapshotBackupResult,
  type SystemBlobConfig,
  type VerbResult,
  assertBlobMimeMatches,
  assertSafeId,
  assertSafeRelativePath,
  assertStrictJcs,
  findDiagnosticCode,
  normalizeIoReplyCore,
  parseJcs,
} from "@capcli/protocol";
import { encodeBase64, fileExists, nowMs, readBlobSource, readFileBytes, sha256Bytes, unlinkFile, writeBinaryFile } from "@capcli/runtime";
import { createSurfaceBusClient, resolveScopedPermit } from "./bus.wire.js";
import { createS3Deps, resolveWorkspaceMirror } from "./daemon-runtime.wire.js";
import { fail, verbOk } from "./policy.core.js";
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
  const outDir = target.length > 0 ? target : `${ctx.state_dir}/private/snapshots`;
  const safeOutDir = ctx.mode === "remote" ? assertSafeRelativePath(outDir) : outDir;
  if (opts.dry_run) return dataOk({ dry_run: true, out_dir: safeOutDir }, "capcli data backup");
  const snap = createBackupSnapshot(store, ctx.mode === "remote" ? `${ctx.state_dir}/private/snapshots` : safeOutDir, nowMs());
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
      ? `${ctx.state_dir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
      : target;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspace_dir, undefined);
  if (opts.dry_run) {
    if (!fileExists(snapPath)) fail(DiagCode.E_CONTRACT_VIOLATION, `snapshot ${target} not found at ${snapPath}`, { culprit: "caller" });
    return dataOk({ dry_run: true, snapshot: target, snapshot_path: snapPath }, `capcli data restore ${target} --confirm`);
  }
  if (ctx.endpoint !== undefined) fail(DiagCode.E_CONTRACT_VIOLATION, "stop daemon with capcli down before restore");
  store.close();
  await restoreFromSnapshot(
    store.db_path,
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
  const bytes = readBlobSource(ctx.workspace_dir, target, { excludePrefixes: [".capcli"] });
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
      ctx.supervisor !== undefined ? await ctx.supervisor.repair(repairReq) : await createSurfaceBusClient(ctx.state_dir).repair(repairReq);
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
  const { auth, scope_key: scopeKey } = resolveScopedPermit(store, ctx, opts);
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
