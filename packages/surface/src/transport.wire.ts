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
import type { TransportApp } from "@capcli/protocol";
import { decodeBase64, newTraceId, writeConfinedFile } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { openExistingStore, openReadonlyStore } from "./bus.wire.js";
import { executeTransportCommand } from "./dispatch.wire.js";
import type { CapcliTransportDeps, SurfaceContext, SurfaceTextRenderer } from "./surface.types.js";
import { openSyncCacheDb } from "./sync-cache.wire.js";
import { buildSyncDbConfig, classifySyncError } from "./sync.core.js";

export function buildTransportDeps(
  input: Pick<CapcliTransportDeps, "store" | "sync_db_handle" | "headers" | "is_tty" | "mode" | "readonly_store" | "render_text"> & {
    readonly ctx: SurfaceContext;
  },
): CapcliTransportDeps {
  const { store, sync_db_handle, ctx, headers, is_tty, mode, render_text } = input;
  return {
    store,
    workspace_dir: ctx.workspace_dir,
    state_dir: ctx.state_dir,
    endpoint: ctx.endpoint,
    permit_token: ctx.permit_token,
    trusted_uid: ctx.host_uid,
    headers,
    is_tty: is_tty,
    sync_db: buildSyncDbConfig(ctx.state_dir),
    sync_db_handle: sync_db_handle,
    mode,
    readonly_store: input.readonly_store,
    render_text: render_text,
    on_watch_tick: ctx.on_watch_tick,
    supervisor: ctx.supervisor,
    mirror: ctx.mirror,
  };
}

export async function withLocalTransportApp<T>(
  ctx: SurfaceContext,
  channel: {
    readonly permit_token?: string | undefined;
    readonly headers: Readonly<Record<string, string>>;
    readonly is_tty: boolean;
    readonly readonly_store?: boolean | undefined;
    readonly render_text?: SurfaceTextRenderer | undefined;
  },
  fn: (app: TransportApp<TransportInvocationInput>) => Promise<T>,
): Promise<T> {
  const store = channel.readonly_store === true ? openReadonlyStore(ctx) : openExistingStore(ctx);
  try {
    const sync_db_handle = await openSyncCacheDb(buildSyncDbConfig(ctx.state_dir));
    try {
      return await fn(
        createCapcliTransportApp(
          buildTransportDeps({
            store,
            sync_db_handle: sync_db_handle,
            ctx: { ...ctx, permit_token: channel.permit_token },
            headers: channel.headers,
            is_tty: channel.is_tty,
            mode: "local",
            readonly_store: channel.readonly_store,
            render_text: channel.render_text,
          }),
        ),
      );
    } finally {
      sync_db_handle.close();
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

function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp<TransportInvocationInput> {
  return {
    ...CAPCLI_TRANSPORT_APP,
    invoke: async (input: TransportInvocationInput) => (await invokeCapcliTransportWithFiles(deps, input)).result,
  };
}

function persistClientOutputs(deps: CapcliTransportDeps, picked: VerbResult, opts: CommandOptions): void {
  if (deps.mode === "remote") return;
  if (picked.client_files !== undefined) {
    for (const [relPath, b64] of objectEntries(picked.client_files)) {
      writeConfinedFile(deps.workspace_dir, assertSafeRelativePath(relPath), decodeBase64(b64));
    }
  }
  const outIsClientFile = opts.out !== undefined && (picked.client_files?.[opts.out] !== undefined || picked.data["out"] === opts.out);
  if (opts.out !== undefined && opts.out.length > 0 && !outIsClientFile) {
    const outJson =
      picked.sync_frame?.json ??
      (picked.render_entities !== undefined
        ? JSON.stringify({ ...picked.data, items: picked.render_entities })
        : JSON.stringify(picked.data));
    writeConfinedFile(deps.workspace_dir, assertSafeRelativePath(opts.out), utf8Bytes(outJson));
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

export function withSyncCacheRebuildOutcome(deps: Pick<CapcliTransportDeps, "sync_db_handle">, result: VerbResult): VerbResult {
  const outcome = deps.sync_db_handle.consumeRebuildOutcome();
  if (outcome === null) return result;
  const field = { reason: outcome.reason, quarantine_path: outcome.quarantine_path };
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
  const trace_id = input.traceId || newTraceId();
  try {
    const cmd = await executeTransportCommand(deps, { ...input, traceId: trace_id }, remoteArchive);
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
      render_text: deps.render_text,
    });
    persistClientOutputs(deps, normalized, opts);
    const delivered = receiptOutResult(normalized, opts, deps.mode === "remote");
    return {
      result: buildTransportOkResult(delivered, delivered === normalized ? rendered : "", trace_id),
      client_files: normalized.client_files,
    };
  } catch (error) {
    return { result: mapTransportFailure(classifySyncError(error, error instanceof Error ? error.message : String(error)), trace_id) };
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

function tokenCageExempt(picked: VerbResult, opts: CommandOptions): boolean {
  return opts.quiet || (opts.out !== undefined && opts.out.length > 0 && picked.ok);
}

function assertPreFormatTokenCage(picked: VerbResult, opts: CommandOptions, input: TransportInvocationInput, effectiveTty: boolean): void {
  if (tokenCageExempt(picked, opts)) return;
  if (input.sync.format === "json") {
    assertTokenCage("json", utf8Bytes(picked.sync_frame?.json ?? JSON.stringify(picked.data)).byteLength);
    return;
  }
  if (effectiveTty || picked.sync_frame === undefined) return;
  const cageKind = resolveTokenCageKind(picked, opts);
  if (cageKind !== null) assertTokenCage(cageKind, utf8Bytes(picked.sync_frame.text).byteLength);
}

function assertRenderedTokenCage(
  picked: VerbResult,
  opts: CommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  rendered: string,
): void {
  if (tokenCageExempt(picked, opts) || input.sync.format === "json" || effectiveTty || picked.sync_frame !== undefined) return;
  const cageKind = resolveTokenCageKind(picked, opts);
  if (cageKind !== null) assertTokenCage(cageKind, utf8Bytes(rendered).byteLength);
}

function renderTransportOutput(args: {
  readonly picked: VerbResult;
  readonly opts: CommandOptions;
  readonly input: TransportInvocationInput;
  readonly effectiveTty: boolean;
  readonly remote: boolean;
  readonly render_text?: SurfaceTextRenderer | undefined;
}): string {
  const { picked, opts, input, effectiveTty, remote, render_text } = args;
  const cageApplies = remote || !picked.state_modified;
  if (cageApplies) assertPreFormatTokenCage(picked, opts, input, effectiveTty);
  const rendered =
    opts.quiet || picked.sync_frame !== undefined ? "" : (render_text?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
  if (cageApplies) assertRenderedTokenCage(picked, opts, input, effectiveTty, rendered);
  return rendered;
}
