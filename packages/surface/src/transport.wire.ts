import {
  type CommandOptions,
  FROZEN_LIMITS,
  type JcsObject,
  type TransportInvocationResult as ProtocolTransportResult,
  type SharedCommandOptions,
  type SourceArchive,
  TRANSPORT_CAPABILITIES,
  type VerbResult,
  assertSafeRelativePath,
  assertTokenCage,
  buildTransportCommands,
  buildTransportOkResult,
  canonicalizeJcs,
  isJcsObject,
  mapTransportFailure,
  objectEntries,
  parseJcs,
  pickJsonField,
  receiptOutFrame,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, newTraceId, writeConfinedFile } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { executeTransportCommand } from "./dispatch.wire.js";
import { openExistingStore, openReadonlyStore } from "./rpc.wire.js";
import type { CapcliTransportDeps, SurfaceContext, SurfaceTextRenderer, TransportApp } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig, classifySyncError } from "./sync.core.js";

export function buildTransportDeps(
  input: Pick<CapcliTransportDeps, "store" | "syncDbHandle" | "headers" | "isTty" | "mode" | "readonlyStore" | "renderText"> & {
    readonly ctx: SurfaceContext;
  },
): CapcliTransportDeps {
  const { store, syncDbHandle, ctx, headers, isTty, mode, renderText } = input;
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint: ctx.endpoint,
    permitToken: ctx.permitToken,
    trustedUid: ctx.hostUid,
    headers,
    isTty,
    syncDb: buildSyncDbConfig(ctx.stateDir),
    syncDbHandle,
    mode,
    readonlyStore: input.readonlyStore,
    renderText,
    onWatchTick: ctx.onWatchTick,
    supervisor: ctx.supervisor,
    mirror: ctx.mirror,
  };
}

export async function withLocalTransportApp<T>(
  ctx: SurfaceContext,
  channel: {
    readonly permitToken?: string | undefined;
    readonly headers: Readonly<Record<string, string>>;
    readonly isTty: boolean;
    readonly readonlyStore?: boolean | undefined;
    readonly renderText?: SurfaceTextRenderer | undefined;
  },
  fn: (app: TransportApp) => Promise<T>,
): Promise<T> {
  const store = channel.readonlyStore === true ? openReadonlyStore(ctx) : openExistingStore(ctx);
  try {
    const syncDbHandle = await openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
    try {
      return await fn(
        createCapcliTransportApp(
          buildTransportDeps({
            store,
            syncDbHandle,
            ctx: { ...ctx, permitToken: channel.permitToken },
            headers: channel.headers,
            isTty: channel.isTty,
            mode: "local",
            readonlyStore: channel.readonlyStore,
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

const CAPCLI_TRANSPORT_APP = {
  name: "capcli",
  version: FROZEN_LIMITS.PROTOCOL_VERSION,
  capabilities: TRANSPORT_CAPABILITIES,
  commands: buildTransportCommands(),
};

export function receiptOutResult(picked: VerbResult, opts: SharedCommandOptions, remote: boolean): VerbResult {
  if (remote || opts.out === undefined || opts.out.length === 0 || !picked.ok) return picked;
  return {
    ...picked,
    data: { out: opts.out },
    render_entities: undefined,
    presentation: undefined,
    sync_frame: receiptOutFrame(opts.out, picked.sync_frame?.token ?? null),
  };
}

function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    ...CAPCLI_TRANSPORT_APP,
    invoke: async (input: TransportInvocationInput) => (await invokeCapcliTransportWithFiles(deps, input)).result,
  };
}

function persistClientOutputs(deps: CapcliTransportDeps, picked: VerbResult, opts: CommandOptions): void {
  if (deps.mode === "remote") return;
  if (picked.client_files !== undefined) {
    for (const [relPath, b64] of objectEntries(picked.client_files)) {
      writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(relPath), decodeBase64(b64));
    }
  }
  const outIsClientFile = opts.out !== undefined && (picked.client_files?.[opts.out] !== undefined || picked.data["out"] === opts.out);
  if (opts.out !== undefined && opts.out.length > 0 && !outIsClientFile) {
    const outJson =
      picked.sync_frame?.json ??
      (picked.render_entities !== undefined
        ? JSON.stringify({ ...picked.data, items: picked.render_entities })
        : JSON.stringify(picked.data));
    writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(opts.out), utf8Bytes(outJson));
  }
}

const frameObjectOf = (result: VerbResult): JcsObject => {
  if (result.sync_frame === undefined) return {};
  try {
    const parsed = parseJcs(result.sync_frame.json);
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
    ...(result.render_entities !== undefined ? { entities: result.render_entities, items: result.render_entities } : {}),
    ...(result.sync_frame !== undefined ? { token: result.sync_frame.token, kind: result.sync_frame.kind } : {}),
  };
}

export function withSyncCacheRebuildOutcome(deps: Pick<CapcliTransportDeps, "syncDbHandle">, result: VerbResult): VerbResult {
  const outcome = deps.syncDbHandle.consumeRebuildOutcome();
  if (outcome === null) return result;
  const field = { reason: outcome.reason, quarantine_path: outcome.quarantinePath };
  const frame = frameObjectOf(result);
  return {
    ...result,
    data: { ...result.data, sync_cache_rebuilt: field },
    ...(result.sync_frame !== undefined
      ? { sync_frame: { ...result.sync_frame, json: canonicalizeJcs({ ...frame, sync_cache_rebuilt: field }) } }
      : {}),
  };
}

export async function invokeCapcliTransportWithFiles(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: ProtocolTransportResult; readonly client_files?: Readonly<Record<string, string>> | undefined }> {
  const traceId = input.traceId || newTraceId();
  const authRef: { permitId?: string | undefined } = {};
  try {
    const cmd = await executeTransportCommand(deps, { ...input, traceId }, authRef, remoteArchive);
    if (cmd.kind === "conflict") return { result: cmd.result };
    const { opts, effectiveTty } = cmd;
    const result = withSyncCacheRebuildOutcome(deps, cmd.result);
    const picked =
      opts.pick !== undefined
        ? { ...result, sync_frame: undefined, presentation: undefined, data: { picked: pickJsonField(pickSourceOf(result), opts.pick) } }
        : result;
    const normalized =
      opts.quiet && picked.sync_frame !== undefined ? { ...picked, sync_frame: { ...picked.sync_frame, text: "" } } : picked;
    const rendered = renderTransportOutput({
      picked: normalized,
      opts,
      input,
      effectiveTty,
      remote: deps.mode === "remote",
      renderText: deps.renderText,
    });
    persistClientOutputs(deps, normalized, opts);
    const delivered = receiptOutResult(normalized, opts, deps.mode === "remote");
    return {
      result: buildTransportOkResult(delivered, delivered === normalized ? rendered : "", traceId),
      client_files: normalized.client_files,
    };
  } catch (error) {
    return { result: mapTransportFailure(classifySyncError(error, error instanceof Error ? error.message : String(error)), traceId) };
  }
}

type TokenCageKind = "status" | "caps" | "leaf";

function hasSyncSurface(picked: VerbResult): boolean {
  return picked.sync_frame !== undefined || picked.presentation !== undefined;
}

function isCapsCage(picked: VerbResult, opts: CommandOptions): boolean {
  return picked.verb === "status" && "caps" in opts && Boolean(opts.caps || opts.attention) && hasSyncSurface(picked);
}

function isLeafCage(picked: VerbResult, opts: CommandOptions): boolean {
  if (picked.verb === "query" || picked.verb === "inspect") return true;
  const emitOrDrift = picked.verb === "emit" || (picked.verb === "status" && "drift" in opts && Boolean(opts.drift));
  return emitOrDrift && hasSyncSurface(picked);
}

function resolveTokenCageKind(picked: VerbResult, opts: CommandOptions): TokenCageKind | null {
  if (isCapsCage(picked, opts)) return "caps";
  if (picked.verb === "status" && !("drift" in opts && opts.drift)) return "status";
  if (isLeafCage(picked, opts)) return "leaf";
  return null;
}

function assertRenderTokenCage(
  picked: VerbResult,
  opts: CommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  rendered: string,
): void {
  if (opts.quiet) return;
  if (opts.out !== undefined && opts.out.length > 0 && picked.ok) return;
  if (input.sync.format === "json") {
    assertTokenCage("json", utf8Bytes(picked.sync_frame?.json ?? JSON.stringify(picked.data)).byteLength);
    return;
  }
  if (effectiveTty) return;
  const cageKind = resolveTokenCageKind(picked, opts);
  if (cageKind !== null) assertTokenCage(cageKind, utf8Bytes(picked.sync_frame?.text ?? rendered).byteLength);
}

function renderTransportOutput(args: {
  readonly picked: VerbResult;
  readonly opts: CommandOptions;
  readonly input: TransportInvocationInput;
  readonly effectiveTty: boolean;
  readonly remote: boolean;
  readonly renderText?: SurfaceTextRenderer | undefined;
}): string {
  const { picked, opts, input, effectiveTty, remote, renderText } = args;
  const rendered = opts.quiet || picked.sync_frame !== undefined ? "" : (renderText?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
  if (!remote && picked.state_modified) return rendered;
  assertRenderTokenCage(picked, opts, input, effectiveTty, rendered);
  return rendered;
}
