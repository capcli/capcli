import type { EngineStore } from "@capcli/engine";
import { readActiveRegistry } from "@capcli/engine";
import {
  createBackupSnapshot,
  getBlob,
  readInstanceConfig,
  reconcileAmbiguousIoRow,
  repairQuarantinedCell,
  restoreFromSnapshot,
} from "@capcli/engine";
import type { DataCommandOptions, VerbResult } from "@capcli/protocol";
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
import { resolveScopedPermit } from "./auth.wire.js";
import { createSurfaceBusClient } from "./bus-client.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";

import type { SurfaceContext } from "./surface.types.js";

const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;

const dataOk = (
  data: VerbResult["data"],
  nextCommand: string,
  extra: { readonly stateModified?: boolean | undefined; readonly clientFiles?: VerbResult["clientFiles"] } = {},
): VerbResult => ({
  ok: true,
  verb: "data",
  stateModified: extra.stateModified === true,
  data,
  ...(extra.clientFiles !== undefined ? { clientFiles: extra.clientFiles } : {}),
  nextCommand,
});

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

function runDataBackupVerb(store: EngineStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): VerbResult {
  const outDir = target.length > 0 ? target : `${ctx.stateDir}/private/snapshots`;
  const safeOutDir = ctx.mode === "remote" ? assertSafeRelativePath(outDir) : outDir;
  if (opts.dryRun) return dataOk({ dry_run: true, out_dir: safeOutDir }, "capcli data backup");
  const snap = createBackupSnapshot(store, ctx.mode === "remote" ? `${ctx.stateDir}/private/snapshots` : safeOutDir, nowMs());
  if (ctx.mode === "remote") {
    const { relOut, b64 } = backupTempSnap(snap, safeOutDir);
    return dataOk({ snapshot_id: snap.snapshot_id, file_path: relOut }, "capcli status", { clientFiles: { [relOut]: b64 } });
  }
  return dataOk({ snapshot_id: snap.snapshot_id, file_path: snap.file_path }, "capcli status");
}

async function runDataRestoreVerb(store: EngineStore, ctx: SurfaceContext, target: string, opts: DataCommandOptions): Promise<VerbResult> {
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
    return dataOk({ dry_run: true, snapshot: target, snapshot_path: snapPath }, `capcli data restore ${target} --confirm`);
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
  return dataOk({ restored: target }, "capcli up", { stateModified: true });
}

interface DataBlobVerbInput {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly scopeKey: string;
  readonly target: string;
  readonly opts: DataCommandOptions;
}

function runDataBlobPutVerb({ store, ctx, scopeKey, target, opts }: DataBlobVerbInput): VerbResult {
  if (ctx.mode === "remote" && !opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "remote blob-put must use control endpoint" });
  const bytes = readWorkspaceBlobSource(ctx.workspaceDir, target);
  assertBlobMimeMatches(bytes, opts.mime ?? "application/octet-stream");
  if (opts.dryRun) return dataOk({ dry_run: true, sha256: sha256Bytes(bytes), bytes: bytes.byteLength }, "capcli data blob-put <file>");
  const sha256 = uploadWorkspaceBlob(store, scopeKey, bytes, opts.mime ?? "application/octet-stream");
  return dataOk({ sha256 }, "capcli status", { stateModified: true });
}

function runDataBlobGetVerb({ store, ctx, scopeKey, target, opts }: DataBlobVerbInput): VerbResult {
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
    return dataOk({ dry_run: true, sha256: blob.sha256, bytes: blob.bytes.byteLength }, "capcli data blob-get <sha256> --out <file>");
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
  return dataOk({ sha256: blob.sha256, out: outPath }, "capcli status", { clientFiles });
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
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `data repair target ${target} is ambiguous: cell ${target} and view provider ${target} share the bare data-repair namespace; repair the cell via ${target}:<partition_key>; provider repair requires renaming the cell or the provider and re-applying`,
      culprit: "caller",
      nextCommand: `capcli data repair ${target}:<partition_key> --confirm`,
    });
  if (kind === "provider") {
    const repairReq = { provider: target, ...(opts.dropPoison ? { drop_poison: true } : {}) };
    const result =
      ctx.supervisor !== undefined ? await ctx.supervisor.repair(repairReq) : await createSurfaceBusClient(ctx.stateDir).repair(repairReq);
    return dataOk({ provider: target, ...result }, "capcli status --caps", { stateModified: true });
  }
  if (!opts.confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "data repair requires --confirm" });
  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison), nowMs());
  return dataOk({ cell_type: repaired.cell_type, partition_key: repaired.partition_key }, "capcli status", { stateModified: true });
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
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `ambiguous io ${JSON.stringify(target)} not found; run capcli inspect ambiguous`,
      culprit: "caller",
      nextCommand: "capcli inspect ambiguous",
    });
  return dataOk({ io_id: target, reconciled: true }, "capcli status", { stateModified: true });
}

export async function runDataVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: DataCommandOptions,
): Promise<VerbResult> {
  assertDataArgShape(sub, target, opts);
  const { auth, scopeKey } = resolveScopedPermit(store, ctx, opts);
  if (sub === "blob-put") return runDataBlobPutVerb({ store, ctx, scopeKey, target, opts });
  if (sub === "blob-get") return runDataBlobGetVerb({ store, ctx, scopeKey, target, opts });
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
  assertSubcommandFlagRules(sub, [
    [["blob-put"], opts.mime !== undefined, `--mime is invalid for data ${sub}; valid on data blob-put`],
    [["repair"], opts.dropPoison === true, `--drop-poison is invalid for data ${sub}; valid on data repair`],
    [["reconcile-io"], opts.resolution !== undefined || opts.payload !== undefined, `--resolution/--payload are invalid for data ${sub}`],
    [["backup", "restore", "blob-put", "blob-get"], opts.dryRun === true, `--dry-run is invalid for data ${sub}; use --confirm`],
    [["restore", "repair", "reconcile-io"], opts.confirm === true, `--confirm is invalid for data ${sub}`],
  ]);
}
