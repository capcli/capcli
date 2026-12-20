import { writeConfinedFile } from "@capcli/engine";
import { FROZEN_LIMITS, type SourceArchive, assertSafeRelativePath } from "@capcli/protocol";
import { type TransportApp, type TransportInvocationInput, type TransportInvocationResult, encodeUtf8 } from "@dyffr/contracts";
import { executeTransportCommand } from "./dyffr-dispatch.wire";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportOkResultCore, classifyErrorInstanceCore, mapTransportFailureCore } from "./error-map.core";
import { decodeBase64 } from "./fs.adapter";
import { pickJsonFieldCore } from "./jcs-payload.core";
import { extractErrorInfoAdapter, newTraceIdAdapter } from "./runtime.adapter";
import { assertTokenCageCore, buildTransportCommandsCore } from "./surface-policy.core";
import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types";
import { TRANSPORT_CAPABILITIES, buildSyncDbConfigCore } from "./sync-options.core";

export { TRANSPORT_CAPABILITIES };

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
  return mapTransportFailureCore(classifyErrorInstanceCore(error, traceId, false), traceId);
}

function persistClientOutputs(deps: CapcliTransportDeps, picked: VerbResult, opts: VerbCommandOptions): void {
  if (deps.remoteMode === true) return;
  if (picked.clientFiles !== undefined) {
    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
      writeConfinedFile(deps.workspaceDir, assertSafeRelativePath(relPath), decodeBase64(b64));
    }
  }
  if (opts.out !== undefined && opts.out.length > 0) {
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
    return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
  } catch (error) {
    const info = extractErrorInfoAdapter(error instanceof Error ? error : new Error(String(error)));
    return { result: mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig), traceId) };
  }
}

const _resolveRenderedText = (picked: VerbResult, opts: VerbCommandOptions, renderText?: SurfaceTextRenderer): string => {
  if (opts.quiet || picked.syncFrame !== undefined) return "";
  return renderText !== undefined ? renderText(picked, false) : JSON.stringify(picked.data);
};

function renderTransportOutput(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  remoteMode: boolean,
  renderText?: SurfaceTextRenderer,
): string {
  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : (renderText?.(picked, effectiveTty) ?? JSON.stringify(picked.data));
  if (!remoteMode && picked.stateModified) {
    return rendered;
  }
  if (input.sync.format === "json") {
    assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
  } else if (!effectiveTty && !opts.quiet) {
    if (
      picked.verb === "status" &&
      (opts.caps || opts.attention) &&
      (picked.syncFrame !== undefined || picked.presentation !== undefined)
    ) {
      assertTokenCageCore("caps", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
    } else if (picked.verb === "status" && !opts.drift) {
      assertTokenCageCore("status", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
    } else if (
      picked.verb === "query" ||
      picked.verb === "inspect" ||
      ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) &&
        (picked.syncFrame !== undefined || picked.presentation !== undefined))
    ) {
      assertTokenCageCore("leaf", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
    }
  }
  return rendered;
}
