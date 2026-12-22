import {
  createBackupSnapshot,
  getBlob,
  narrowScopeKey,
  reconcileAmbiguousIo,
  repairQuarantinedCell,
  restoreFromSnapshot,
  unlinkFile,
} from "@capcli/engine";
import {
  type DataSubcommand,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  assertSafeRelativePath,
  createCapcliError,
  findDiagnosticCode,
  parseJcs,
} from "@capcli/protocol";
import { assertSafeId } from "@dyffr/contracts";
import { readWorkspaceBlobPolicy, readWorkspaceBlobSource, uploadWorkspaceBlob } from "./archive.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { assertBlobMimeMatchesCore } from "./blob-mime.core.js";
import { encodeBase64Bytes, fileExistsAdapter, readFileBytesAdapter, sha256BytesAdapter, writeBinaryFileAdapter } from "./fs.adapter.js";
import { resolveWorkspaceMirror } from "./runtime.wire.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";

const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;

type BackupSnapshot = { readonly snapshotId: string; readonly filePath: string };

const backupTempSnap = (snap: BackupSnapshot, safeOutDir: string): { readonly relOut: string; readonly b64: string } => {
  try {
    const bytes = readFileBytesAdapter(snap.filePath);
    if (bytes.byteLength > MAX_INLINE_RPC_BYTES) {
      throw createCapcliError(
        "E_EGRESS_OVERFLOW",
        `snapshot ${bytes.byteLength} bytes exceeds inline RPC limit; backup locally or via mirror`,
        "engine",
        bytes.byteLength,
        MAX_INLINE_RPC_BYTES,
      );
    }
    return { relOut: `${safeOutDir}/${snap.snapshotId}.db`, b64: encodeBase64Bytes(bytes) };
  } finally {
    unlinkFile(snap.filePath);
  }
};

function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string, opts: VerbCommandOptions): VerbResult {
  const outDir = target.length > 0 ? target : `${ctx.stateDir}/private/snapshots`;
  const safeOutDir = ctx.remoteMode ? assertSafeRelativePath(outDir) : outDir;
  if (opts.dryRun)
    return { verb: "data", stateModified: false, data: { dry_run: true, out_dir: safeOutDir }, nextCommand: "capcli data backup" };
  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : safeOutDir);
  if (ctx.remoteMode) {
    const { relOut, b64 } = backupTempSnap(snap, safeOutDir);
    return {
      verb: "data",
      stateModified: false,
      data: { snapshot_id: snap.snapshotId, file_path: relOut },
      clientFiles: { [relOut]: b64 },
      nextCommand: "capcli status",
    };
  }
  return {
    verb: "data",
    stateModified: false,
    data: { snapshot_id: snap.snapshotId, file_path: snap.filePath },
    nextCommand: "capcli status",
  };
}

async function runDataRestoreVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (!opts.dryRun && !opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "data restore requires --dry-run or --confirm");
  const snapPath =
    !fileExistsAdapter(target) && !target.includes("/") && !target.endsWith(".db")
      ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
      : target;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
  if (opts.dryRun) {
    if (!fileExistsAdapter(snapPath))
      throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot ${target} not found at ${snapPath}`, "caller");
    return {
      verb: "data",
      stateModified: false,
      data: { dry_run: true, snapshot: target, snapshot_path: snapPath },
      nextCommand: `capcli data restore ${target} --confirm`,
    };
  }
  if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
  store.close();
  await restoreFromSnapshot(store.dbPath, snapPath, mirrorUri !== undefined ? { uri: mirrorUri } : undefined);
  return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
}

function runDataBlobPutVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  if (ctx.remoteMode && !opts.dryRun) throw createCapcliError("E_CONTRACT_VIOLATION", "remote blob-put must use control endpoint");
  const bytes = readWorkspaceBlobSource(ctx.workspaceDir, target);
  assertBlobMimeMatchesCore(bytes, opts.mime ?? "application/octet-stream");
  if (opts.dryRun)
    return {
      verb: "data",
      stateModified: false,
      data: { dry_run: true, sha256: sha256BytesAdapter(bytes), bytes: bytes.byteLength },
      nextCommand: "capcli data blob-put <file>",
    };
  const sha256 = uploadWorkspaceBlob(store, scopeKey, bytes, opts.mime ?? "application/octet-stream");
  return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
}

function runDataBlobGetVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  if (opts.out === undefined && !opts.dryRun)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      "missing --out <file> for data blob-get; usage: capcli data blob-get <sha256> --out <file>",
      "caller",
      undefined,
      undefined,
      "capcli data blob-get <sha256> --out <file>",
    );
  const policy = readWorkspaceBlobPolicy(store);
  const blob = getBlob(store, scopeKey, target, policy.strict_blob_isolation);
  if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
  if (opts.dryRun)
    return {
      verb: "data",
      stateModified: false,
      data: { dry_run: true, sha256: blob.sha256, bytes: blob.bytes.byteLength },
      nextCommand: "capcli data blob-get <sha256> --out <file>",
    };
  if (ctx.remoteMode && blob.bytes.byteLength > MAX_INLINE_RPC_BYTES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `blob ${blob.bytes.byteLength} bytes exceeds inline RPC limit`,
      "caller",
      blob.bytes.byteLength,
      MAX_INLINE_RPC_BYTES,
    );
  }
  const outPath = ctx.remoteMode ? assertSafeRelativePath(opts.out ?? "") : (opts.out ?? "");
  const clientFiles = ctx.remoteMode ? { [outPath]: encodeBase64Bytes(blob.bytes) } : undefined;
  if (!ctx.remoteMode) writeBinaryFileAdapter(outPath, blob.bytes);
  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: outPath }, clientFiles, nextCommand: "capcli status" };
}

function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
  if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "data repair requires --confirm");
  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison));
  return {
    verb: "data",
    stateModified: true,
    data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
    nextCommand: "capcli status",
  };
}

export async function runDataVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  assertDataArgShape(sub, target, opts);
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
  const handlers: Readonly<Record<Exclude<DataSubcommand, "blob-put" | "blob-get">, () => Promise<VerbResult> | VerbResult>> = {
    backup: () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
      return runDataBackupVerb(store, ctx, target, opts);
    },
    restore: () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data restore requires root scope");
      return runDataRestoreVerb(store, ctx, target, opts);
    },
    repair: () => runDataRepairVerb(store, scopeKey, target, opts),
    "reconcile-io": () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "reconcile-io requires root scope");
      if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "data reconcile-io requires --confirm");
      const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
      const reconciled =
        (opts.resolution ?? "ok") === "ok"
          ? reconcileAmbiguousIo(store, { ioId: target, resolution: "ok", ...(payload !== undefined ? { payload } : {}) })
          : reconcileAmbiguousIo(store, {
              ioId: target,
              resolution: "fail",
              ...(errCode !== undefined ? { errorCode: errCode } : {}),
            });
      if (!reconciled)
        throw createCapcliError(
          "E_CONTRACT_VIOLATION",
          `ambiguous io ${JSON.stringify(target)} not found; run capcli inspect ambiguous`,
          "caller",
          undefined,
          undefined,
          "capcli inspect ambiguous",
        );
      return { verb: "data", stateModified: true, data: { io_id: target, reconciled: true }, nextCommand: "capcli status" };
    },
  };
  return handlers[sub]();
}

function assertDataArgShape(sub: DataSubcommand, target: string, opts: VerbCommandOptions): void {
  if (sub !== "backup" && target.length === 0)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `missing <arg> for data ${sub}; usage: capcli data ${sub} <arg>`,
      "caller",
      undefined,
      undefined,
      `capcli data ${sub} <arg>`,
    );
  const rules: readonly (readonly [readonly string[], boolean, string])[] = [
    [["blob-put"], opts.mime !== undefined, `--mime is invalid for data ${sub}; valid on data blob-put`],
    [["repair"], opts.dropPoison === true, `--drop-poison is invalid for data ${sub}; valid on data repair`],
    [["reconcile-io"], opts.resolution !== undefined || opts.payload !== undefined, `--resolution/--payload are invalid for data ${sub}`],
    [["backup", "restore", "blob-put", "blob-get"], opts.dryRun === true, `--dry-run is invalid for data ${sub}; use --confirm`],
    [["restore", "repair", "reconcile-io"], opts.confirm === true, `--confirm is invalid for data ${sub}`],
  ];
  for (const [allowed, present, message] of rules) {
    if (present && !allowed.includes(sub)) throw createCapcliError("E_CONTRACT_VIOLATION", message, "caller");
  }
}
