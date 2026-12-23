import { openEngineStore } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import {
  FROZEN_LIMITS,
  type JcsObject,
  type SourceArchive,
  assertSafeRelativePath,
  canonicalizeJcs,
  isJcsObject,
  objectEntries,
  parseJcs,
  pickJsonField,
  receiptOutFrame,
} from "@capcli/protocol";
import { decodeBase64, newTraceId, writeConfinedFile } from "@capcli/runtime";
import { type TransportApp, type TransportInvocationInput, type TransportInvocationResult, encodeUtf8 } from "@dyffr/contracts";
import { executeTransportCommand } from "./dyffr-dispatch.wire.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { extractErrorInfo } from "./runtime.adapter.js";
import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig } from "./sync-options.core.js";
import { assertTokenCage } from "./token-cage.core.js";
import { TRANSPORT_CAPABILITIES, buildTransportCommands } from "./transport-commands.core.js";
import { buildTransportOkResult, classifyErrorInstance, mapTransportFailure } from "./transport-error.core.js";

export function buildTransportDeps(input: {
  readonly store: CapcliTransportDeps["store"];
  readonly syncDbHandle: CapcliTransportDeps["syncDbHandle"];
  readonly ctx: SurfaceContext;
  readonly headers: Readonly<Record<string, string>>;
  readonly isTty: boolean;
  readonly remoteMode?: boolean | undefined;
  readonly renderText?: SurfaceTextRenderer | undefined;
}): CapcliTransportDeps {
  const { store, syncDbHandle, ctx, headers, isTty, remoteMode = false, renderText } = input;
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint: ctx.endpoint,
    permitToken: ctx.permitToken,
    hostUid: ctx.hostUid,
    headers,
    isTty,
    syncDb: buildSyncDbConfig(ctx.stateDir),
    syncDbHandle,
    remoteMode,
    renderText,
    onWatchTick: ctx.onWatchTick,
  };
}

export async function withLocalTransportApp<T>(
  ctx: SurfaceContext,
  channel: {
    readonly permitToken?: string | undefined;
    readonly headers: Readonly<Record<string, string>>;
    readonly isTty: boolean;
    readonly renderText?: SurfaceTextRenderer | undefined;
  },
  fn: (app: TransportApp) => Promise<T>,
): Promise<T> {
  const store = openEngineStore(ctx.storePath, { lazy: true, mustExist: true });
  try {
    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await fn(
        createCapcliTransportApp(
          buildTransportDeps({
            store,
            syncDbHandle,
            ctx: { ...ctx, permitToken: channel.permitToken },
            headers: channel.headers,
            isTty: channel.isTty,
            remoteMode: false,
            renderText: channel.renderText,
          }),
        ),
      );
    } finally {
      syncDbHandle.close();
    }
  } finally {
    store.close();
  }
}

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommands(),
    invoke: async (input) => (await invokeCapcliTransportWithFiles(deps, input)).result,
  };
}

function persistClientOutputs(deps: CapcliTransportDeps, picked: VerbResult, opts: VerbCommandOptions): void {
  if (deps.remoteMode === true) return;
  if (picked.clientFiles !== undefined) {
    for (const [relPath, b64] of objectEntries(picked.clientFiles)) {
      writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(relPath), decodeBase64(b64));
    }
  }
  const outIsClientFile = opts.out !== undefined && (picked.clientFiles?.[opts.out] !== undefined || picked.data["out"] === opts.out);
  if (opts.out !== undefined && opts.out.length > 0 && !outIsClientFile) {
    const outJson =
      picked.syncFrame?.json ??
      (picked.entities !== undefined ? JSON.stringify({ ...picked.data, items: picked.entities }) : JSON.stringify(picked.data));
    writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(opts.out), encodeUtf8(outJson));
  }
}

const frameObjectOf = (result: VerbResult): JcsObject => {
  if (result.syncFrame === undefined) return {};
  try {
    const parsed = parseJcs(result.syncFrame.json);
    return isJcsObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

export function pickSourceOf(result: VerbResult): JcsObject {
  const frame = frameObjectOf(result);
  return {
    ...result.data,
    ...frame,
    ...(result.entities !== undefined ? { entities: result.entities, items: result.entities } : {}),
    ...(result.syncFrame !== undefined ? { token: result.syncFrame.token, kind: result.syncFrame.kind } : {}),
  };
}

const reportedRebuilds = new WeakSet<object>();

export function withSyncCacheRebuildOutcome(deps: Pick<CapcliTransportDeps, "syncDbHandle">, result: VerbResult): VerbResult {
  const outcome = deps.syncDbHandle.rebuiltFromCorruption;
  if (outcome === null || reportedRebuilds.has(deps.syncDbHandle)) return result;
  reportedRebuilds.add(deps.syncDbHandle);
  const field = { reason: outcome.reason, quarantine_path: outcome.quarantinePath };
  const frame = frameObjectOf(result);
  return {
    ...result,
    data: { ...result.data, sync_cache_rebuilt: field },
    ...(result.syncFrame !== undefined
      ? { syncFrame: { ...result.syncFrame, json: canonicalizeJcs({ ...frame, sync_cache_rebuilt: field }) } }
      : {}),
  };
}

export async function invokeCapcliTransportWithFiles(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }> {
  const traceId = input.traceId || newTraceId();
  const authRef: { permitId?: string | undefined } = {};
  try {
    const cmd = await executeTransportCommand(deps, { ...input, traceId }, authRef, remoteArchive);
    if (cmd.kind === "conflict") return { result: cmd.result };
    const { opts, effectiveTty } = cmd;
    const result = withSyncCacheRebuildOutcome(deps, cmd.result);
    const picked =
      opts.pick !== undefined
        ? { ...result, syncFrame: undefined, presentation: undefined, data: { picked: pickJsonField(pickSourceOf(result), opts.pick) } }
        : result;
    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
    const rendered = renderTransportOutput({
      picked: normalized,
      opts,
      input,
      effectiveTty,
      remoteMode: deps.remoteMode === true,
      renderText: deps.renderText,
    });
    persistClientOutputs(deps, normalized, opts);
    const delivered = receiptOutResultCore(normalized, opts, deps.remoteMode === true);
    return {
      result: buildTransportOkResult(delivered, delivered === normalized ? rendered : "", traceId),
      clientFiles: normalized.clientFiles,
    };
  } catch (error) {
    const info = extractErrorInfo(error instanceof Error ? error : new Error(String(error)));
    return { result: mapTransportFailure(classifyErrorInstance(info.err, info.message, info.isViewSig, info.dyffrError), traceId) };
  }
}

export function receiptOutResultCore(picked: VerbResult, opts: VerbCommandOptions, remoteMode: boolean): VerbResult {
  if (remoteMode || opts.out === undefined || opts.out.length === 0 || picked.failure !== undefined) return picked;
  return {
    ...picked,
    data: { out: opts.out },
    entities: undefined,
    presentation: undefined,
    syncFrame: receiptOutFrame(opts.out, picked.syncFrame?.token ?? null),
  };
}

type TokenCageKind = "status" | "caps" | "leaf";

function hasSyncSurface(picked: VerbResult): boolean {
  return picked.syncFrame !== undefined || picked.presentation !== undefined;
}

function isCapsCage(picked: VerbResult, opts: VerbCommandOptions): boolean {
  return picked.verb === "status" && Boolean(opts.caps || opts.attention) && hasSyncSurface(picked);
}

function isLeafCage(picked: VerbResult, opts: VerbCommandOptions): boolean {
  if (picked.verb === "query" || picked.verb === "inspect") return true;
  const emitOrDrift = picked.verb === "emit" || (picked.verb === "status" && Boolean(opts.drift));
  return emitOrDrift && hasSyncSurface(picked);
}

function resolveTokenCageKind(picked: VerbResult, opts: VerbCommandOptions): TokenCageKind | null {
  if (isCapsCage(picked, opts)) return "caps";
  if (picked.verb === "status" && !opts.drift) return "status";
  if (isLeafCage(picked, opts)) return "leaf";
  return null;
}

function assertRenderTokenCage(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  rendered: string,
): void {
  if (opts.quiet) return;
  if (opts.out !== undefined && opts.out.length > 0 && picked.failure === undefined) return;
  if (input.sync.format === "json") {
    assertTokenCage("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
    return;
  }
  if (effectiveTty) return;
  const cageKind = resolveTokenCageKind(picked, opts);
  if (cageKind !== null) assertTokenCage(cageKind, encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
}

function renderTransportOutput(args: {
  readonly picked: VerbResult;
  readonly opts: VerbCommandOptions;
  readonly input: TransportInvocationInput;
  readonly effectiveTty: boolean;
  readonly remoteMode: boolean;
  readonly renderText?: SurfaceTextRenderer | undefined;
}): string {
  const { picked, opts, input, effectiveTty, remoteMode, renderText } = args;
  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : (renderText?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
  if (!remoteMode && picked.stateModified) return rendered;
  assertRenderTokenCage(picked, opts, input, effectiveTty, rendered);
  return rendered;
}
