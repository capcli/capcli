import { writeConfinedFile } from "@capcli/engine";
import { FROZEN_LIMITS, type SourceArchive, assertSafeRelativePath } from "@capcli/protocol";
import { type TransportApp, type TransportInvocationInput, type TransportInvocationResult, encodeUtf8 } from "@dyffr/contracts";
import { executeTransportCommand } from "./dyffr-dispatch.wire.js";
import type { CapcliTransportDeps } from "./dyffr.types.js";
import { buildTransportOkResultCore, classifyErrorInstanceCore, mapTransportFailureCore } from "./error-map.core.js";
import { decodeBase64 } from "./fs.adapter.js";
import { pickJsonFieldCore } from "./jcs-payload.core.js";
import { extractErrorInfoAdapter, newTraceIdAdapter } from "./runtime.adapter.js";
import { TRANSPORT_CAPABILITIES } from "./surface-exports.wire.js";
import { assertTokenCageCore, buildTransportCommandsCore } from "./surface-policy.core.js";
import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types.js";
import { buildSyncDbConfigCore } from "./sync-options.core.js";

export function buildTransportDeps(
  store: CapcliTransportDeps["store"],
  syncDbHandle: CapcliTransportDeps["syncDbHandle"],
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
  remoteMode = false,
  renderText?: SurfaceTextRenderer,
): CapcliTransportDeps {
  return {
    store,
    workspaceDir: ctx.workspaceDir,
    stateDir: ctx.stateDir,
    endpoint: ctx.endpoint,
    permitToken: ctx.permitToken,
    hostUid: ctx.hostUid,
    headers,
    isTty,
    syncDb: buildSyncDbConfigCore(ctx.stateDir),
    syncDbHandle,
    remoteMode,
    renderText,
    onWatchTick: ctx.onWatchTick,
  };
}

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: async (input) => (await invokeCapcliTransportWithFiles(deps, input)).result,
  };
}

export function mapSurfaceFailure(error: Error | null, traceId: string): TransportInvocationResult {
  if (error === null) return mapTransportFailureCore({ kind: "other", message: "unknown error" }, traceId);
  const info = extractErrorInfoAdapter(error);
  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.dyffrError), traceId);
}

function persistClientOutputs(deps: CapcliTransportDeps, picked: VerbResult, opts: VerbCommandOptions): void {
  if (deps.remoteMode === true) return;
  if (picked.clientFiles !== undefined) {
    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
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

export async function invokeCapcliTransportWithFiles(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }> {
  const traceId = input.traceId || newTraceIdAdapter();
  const authRef: { permitId?: string | undefined } = {};
  try {
    const cmd = await executeTransportCommand(deps, { ...input, traceId }, authRef, remoteArchive);
    if (cmd.kind === "conflict") return { result: cmd.result };
    const { result, opts, effectiveTty } = cmd;
    const pickSource = result.entities !== undefined ? { ...result.data, items: result.entities } : result.data;
    const picked =
      opts.pick !== undefined
        ? { ...result, syncFrame: undefined, presentation: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } }
        : result;
    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
    const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true, deps.renderText);
    persistClientOutputs(deps, normalized, opts);
    const delivered = receiptOutResultCore(normalized, opts, deps.remoteMode === true);
    return {
      result: buildTransportOkResultCore(delivered, delivered === normalized ? rendered : "", traceId),
      clientFiles: normalized.clientFiles,
    };
  } catch (error) {
    const info = extractErrorInfoAdapter(error instanceof Error ? error : new Error(String(error)));
    return { result: mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.dyffrError), traceId) };
  }
}

export function receiptOutResultCore(picked: VerbResult, opts: VerbCommandOptions, remoteMode: boolean): VerbResult {
  if (remoteMode || opts.out === undefined || opts.out.length === 0 || picked.failure !== undefined) return picked;
  const token = picked.syncFrame?.token ?? null;
  return {
    ...picked,
    data: { out: opts.out },
    entities: undefined,
    presentation: undefined,
    syncFrame: {
      kind: "snapshot",
      token,
      text: `out=${JSON.stringify(opts.out)}`,
      json: JSON.stringify(token === null ? { out: opts.out } : { out: opts.out, token }),
    },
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
    assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
    return;
  }
  if (effectiveTty) return;
  const cageKind = resolveTokenCageKind(picked, opts);
  if (cageKind !== null) assertTokenCageCore(cageKind, encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
}

function renderTransportOutput(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  remoteMode: boolean,
  renderText?: SurfaceTextRenderer,
): string {
  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : (renderText?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
  if (!remoteMode && picked.stateModified) return rendered;
  assertRenderTokenCage(picked, opts, input, effectiveTty, rendered);
  return rendered;
}
