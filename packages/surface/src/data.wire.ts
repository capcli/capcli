import {
  createBackupSnapshot,
  getBlob,
  narrowScopeKey,
  readInstanceConfig,
  reconcileAmbiguousIoRow,
  repairQuarantinedCell,
  restoreFromSnapshot,
} from "@capcli/engine";
import {
  type DataSubcommand,
  DiagCode,
  FROZEN_LIMITS,
  assertBlobMimeMatches,
  assertSafeId,
  assertSafeRelativePath,
  assertStrictJcs,
  assertSubcommandFlagRules,
  createCapcliError,
  findDiagnosticCode,
  normalizeIoReplyCore,
  parseJcs,
} from "@capcli/protocol";
import {
  encodeBase64,
  fileExists,
  nowMs,
  readFileBytes,
  readWorkspaceBlobSource,
  sha256Bytes,
  unlinkFile,
  writeBinaryFile,
} from "@capcli/runtime";
import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { createKernelBusClient, readBusToken } from "./bus-client.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { type SurfaceStore, readActiveRegistryJson } from "./store.wire.js";
import type { DataCommandOptions, SurfaceContext, VerbResult } from "./surface.types.js";

const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;

type BackupSnapshot = { readonly snapshot_id: string; readonly file_path: string };

const backupTempSnap = (snap: BackupSnapshot, safeOutDir: string): { readonly relOut: string; readonly b64: string } => {
  try {
    const bytes = readFileBytes(snap.file_path);
    if (bytes.byteLength > MAX_INLINE_RPC_BYTES) {
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `snapshot ${bytes.byteLength} bytes exceeds inline RPC limit; backup locally or via mirror`,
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

function runDataBackupVerb(store: SurfaceStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): VerbResult {
  const outDir = target.length > 0 ? target : `${ctx.stateDir}/private/snapshots`;
  const safeOutDir = ctx.mode === "remote" ? assertSafeRelativePath(outDir) : outDir;
  if (opts.dryRun)
    return {
      ok: true,
      verb: "data",
      stateModified: false,
      data: { dry_run: true, out_dir: safeOutDir },
      nextCommand: "capcli data backup",
    };
  const snap = createBackupSnapshot(store, ctx.mode === "remote" ? `${ctx.stateDir}/private/snapshots` : safeOutDir, nowMs());
  if (ctx.mode === "remote") {
    const { relOut, b64 } = backupTempSnap(snap, safeOutDir);
    return {
      ok: true,
      verb: "data",
      stateModified: false,
      data: { snapshot_id: snap.snapshot_id, file_path: relOut },
      clientFiles: { [relOut]: b64 },
      nextCommand: "capcli status",
    };
  }
  return {
    ok: true,
    verb: "data",
    stateModified: false,
    data: { snapshot_id: snap.snapshot_id, file_path: snap.file_path },
    nextCommand: "capcli status",
  };
}

async function runDataRestoreVerb(store: SurfaceStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): Promise<VerbResult> {
  if (!opts.dryRun && !opts.confirm)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data restore requires --dry-run or --confirm" });
  const snapPath =
    !fileExists(target) && !target.includes("/") && !target.endsWith(".db")
      ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
      : target;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, undefined);
  if (opts.dryRun) {
    if (!fileExists(snapPath))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `snapshot ${target} not found at ${snapPath}`,
        culprit: "caller",
      });
    return {
      ok: true,
      verb: "data",
      stateModified: false,
      data: { dry_run: true, snapshot: target, snapshot_path: snapPath },
      nextCommand: `capcli data restore ${target} --confirm`,
    };
  }
  if (ctx.endpoint !== undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "stop daemon with capcli down before restore" });
  store.close();
  await restoreFromSnapshot(
    store.dbPath,
    snapPath,
    nowMs(),
    mirrorUri !== undefined ? { config: { uri: mirrorUri }, s3: createS3Deps() } : undefined,
  );
  return { ok: true, verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
}

function runDataBlobPutVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: DataCommandOptions,
): VerbResult {
  if (ctx.mode === "remote" && !opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "remote blob-put must use control endpoint" });
  const bytes = readWorkspaceBlobSource(ctx.workspaceDir, target);
  assertBlobMimeMatches(bytes, opts.mime ?? "application/octet-stream");
  if (opts.dryRun)
    return {
      ok: true,
      verb: "data",
      stateModified: false,
      data: { dry_run: true, sha256: sha256Bytes(bytes), bytes: bytes.byteLength },
      nextCommand: "capcli data blob-put <file>",
    };
  const sha256 = uploadWorkspaceBlob(store, scopeKey, bytes, opts.mime ?? "application/octet-stream");
  return { ok: true, verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
}

function runDataBlobGetVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: DataCommandOptions,
): VerbResult {
  if (opts.out === undefined && !opts.dryRun)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "missing --out <file> for data blob-get; usage: capcli data blob-get <sha256> --out <file>",
      culprit: "caller",
      nextCommand: "capcli data blob-get <sha256> --out <file>",
    });
  const policy = readWorkspaceBlobPolicy(store);
  const blob = getBlob(store, scopeKey, target, policy.strict_blob_isolation);
  if (blob === null) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `blob ${target} not found` });
  if (opts.dryRun)
    return {
      ok: true,
      verb: "data",
      stateModified: false,
      data: { dry_run: true, sha256: blob.sha256, bytes: blob.bytes.byteLength },
      nextCommand: "capcli data blob-get <sha256> --out <file>",
    };
  if (ctx.mode === "remote" && blob.bytes.byteLength > MAX_INLINE_RPC_BYTES) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `blob ${blob.bytes.byteLength} bytes exceeds inline RPC limit`,
      culprit: "caller",
      measured: blob.bytes.byteLength,
      ceiling: MAX_INLINE_RPC_BYTES,
    });
  }
  const outPath = ctx.mode === "remote" ? assertSafeRelativePath(opts.out ?? "") : (opts.out ?? "");
  const clientFiles = ctx.mode === "remote" ? { [outPath]: encodeBase64(blob.bytes) } : undefined;
  if (ctx.mode !== "remote") writeBinaryFile(outPath, blob.bytes);
  return {
    ok: true,
    verb: "data",
    stateModified: false,
    data: { sha256: blob.sha256, out: outPath },
    clientFiles,
    nextCommand: "capcli status",
  };
}

type RepairTargetKind = "cell" | "provider" | "ambiguous";

function repairTargetKind(store: SurfaceStore, target: string): RepairTargetKind {
  if (target.includes(":") || target.includes(".")) return "cell";
  const registry = readActiveRegistryJson(store);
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
  store: SurfaceStore,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: DataCommandOptions,
): Promise<VerbResult> {
  const kind = repairTargetKind(store, target);
  if (kind === "ambiguous")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `data repair target ${target} is ambiguous: cell ${target} and view provider ${target} share the bare data-repair namespace; repair the cell via ${target}:<partition_key>; provider repair requires renaming the cell or the provider and re-applying`,
      culprit: "caller",
      nextCommand: `capcli data repair ${target}:<partition_key> --confirm`,
    });
  if (kind === "provider") {
    const repairReq = { provider: target, ...(opts.dropPoison ? { drop_poison: true } : {}) };
    const result =
      ctx.supervisor !== undefined
        ? await ctx.supervisor.repair(repairReq)
        : await createKernelBusClient(ctx.stateDir, readBusToken(ctx.stateDir)).repair(repairReq);
    return {
      ok: true,
      verb: "data",
      stateModified: true,
      data: { provider: target, ...result },
      nextCommand: "capcli status --caps",
    };
  }
  if (!opts.confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data repair requires --confirm" });
  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison));
  return {
    ok: true,
    verb: "data",
    stateModified: true,
    data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
    nextCommand: "capcli status",
  };
}

async function runDataReconcileIoVerb(store: SurfaceStore, target: string, opts: DataCommandOptions): Promise<VerbResult> {
  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
  const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
  const input =
    (opts.resolution ?? "ok") === "ok"
      ? ({ io_id: target, resolution: "ok", ...(payload !== undefined ? { payload } : {}) } as const)
      : ({ io_id: target, resolution: "fail", ...(errCode !== undefined ? { error_code: errCode } : {}) } as const);
  const reply =
    input.resolution === "ok"
      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.io_id)
      : normalizeIoReplyCore(false, undefined, input.error_code ?? DiagCode.E_IO_UPSTREAM, undefined, input.io_id);
  const reconciled = await reconcileAmbiguousIoRow(store, input, reply, nowMs());
  if (!reconciled)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `ambiguous io ${JSON.stringify(target)} not found; run capcli inspect ambiguous`,
      culprit: "caller",
      nextCommand: "capcli inspect ambiguous",
    });
  return { ok: true, verb: "data", stateModified: true, data: { io_id: target, reconciled: true }, nextCommand: "capcli status" };
}

export async function runDataVerb(
  store: SurfaceStore,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: DataCommandOptions,
): Promise<VerbResult> {
  assertDataArgShape(sub, target, opts);
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
  if (auth.principal !== "human")
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `data ${sub} requires human principal` });
  const handlers: Readonly<Record<Exclude<DataSubcommand, "blob-put" | "blob-get">, () => Promise<VerbResult> | VerbResult>> = {
    backup: () => {
      if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "data backup requires root scope" });
      return runDataBackupVerb(store, ctx, target, opts);
    },
    restore: () => {
      if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "data restore requires root scope" });
      return runDataRestoreVerb(store, ctx, target, opts);
    },
    repair: () => runDataRepairVerb(store, ctx, scopeKey, target, opts),
    "reconcile-io": () => {
      if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "reconcile-io requires root scope" });
      if (!opts.confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data reconcile-io requires --confirm" });
      return runDataReconcileIoVerb(store, target, opts);
    },
  };
  return handlers[sub]();
}

function assertDataArgShape(sub: DataSubcommand, target: string, opts: DataCommandOptions): void {
  if (sub !== "backup" && target.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <arg> for data ${sub}; usage: capcli data ${sub} <arg>`,
      culprit: "caller",
      nextCommand: `capcli data ${sub} <arg>`,
    });
  const rules: readonly (readonly [readonly string[], boolean, string])[] = [
    [["blob-put"], opts.mime !== undefined, `--mime is invalid for data ${sub}; valid on data blob-put`],
    [["repair"], opts.dropPoison === true, `--drop-poison is invalid for data ${sub}; valid on data repair`],
    [["reconcile-io"], opts.resolution !== undefined || opts.payload !== undefined, `--resolution/--payload are invalid for data ${sub}`],
    [["backup", "restore", "blob-put", "blob-get"], opts.dryRun === true, `--dry-run is invalid for data ${sub}; use --confirm`],
    [["restore", "repair", "reconcile-io"], opts.confirm === true, `--confirm is invalid for data ${sub}`],
  ];
  assertSubcommandFlagRules(sub, rules);
}
