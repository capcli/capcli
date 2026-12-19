import { recordDenialAndCheckThrash } from "@capcli/governance";
import { FROZEN_LIMITS, type SourceArchive, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { type TransportApp, type TransportInvocationInput, type TransportInvocationResult, encodeUtf8 } from "@dyffr/contracts";
import { executeTransportCommand } from "./dyffr-dispatch.wire";
import {
  TRANSPORT_CAPABILITIES,
  buildSyncDbConfigCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps, SurfaceSyncDbConfig } from "./dyffr.types";
import { decodeBase64Adapter, writeBundleFilesAdapter, writeTextFileAdapter } from "./fs.adapter";
import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter } from "./runtime.adapter";
import { assertTokenCageCore, buildTransportCommandsCore, pickJsonFieldCore } from "./surface-policy.core";
import type { SurfaceContext, SurfaceTextRenderer, VerbCommandOptions, VerbResult } from "./surface.types";

export { TRANSPORT_CAPABILITIES };

export function buildSyncDbConfig(stateDir: string): SurfaceSyncDbConfig {
  return buildSyncDbConfigCore(stateDir);
}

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
    peerUid: ctx.peerUid,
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

export function mapSurfaceFailure(error: unknown, traceId: string): TransportInvocationResult {
  const info = extractErrorInfoAdapter(error);
  return mapTransportFailureCore(classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.dyffrError), traceId);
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
    return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
  } catch (error) {
    const mapped = mapSurfaceFailure(error, traceId);
    if (authRef.permitId !== undefined && mapped.error !== undefined) {
      const code = mapped.error.code;
      if (code === "E_PERMISSION_DENIED" || code === "E_SCOPE_DENIED" || code === "E_TAINT_REJECTED") {
        const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
        const thrash = recordDenialAndCheckThrash(deps.store, authRef.permitId, target, code, nowMsCliAdapter());
        if (thrash.blocked) {
          return {
            result: mapSurfaceFailure(
              createCapcliError("E_THRASH_COOLDOWN", `permit ${authRef.permitId} paused after repeated denials`, "caller"),
              traceId,
            ),
          };
        }
      }
    }
    return { result: mapped };
  }
}

function renderTransportOutput(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  remoteMode: boolean,
  renderText?: SurfaceTextRenderer,
): string {
  const rendered =
    opts.quiet || picked.syncFrame !== undefined
      ? ""
      : renderText !== undefined
        ? renderText(picked, effectiveTty)
        : JSON.stringify(picked.data);
  if (!remoteMode && picked.clientFiles !== undefined) {
    writeBundleFilesAdapter(
      process.cwd(),
      Object.fromEntries(
        Object.entries(picked.clientFiles).map(([relPath, b64]) => [assertSafeRelativePath(relPath), decodeBase64Adapter(b64)]),
      ),
    );
  }
  const hasOut = opts.out !== undefined && opts.out.length > 0;
  if (hasOut) {
    if (!remoteMode && opts.out !== undefined) {
      const outJson =
        picked.syncFrame?.json ??
        (picked.entities !== undefined ? JSON.stringify({ ...picked.data, items: picked.entities }) : JSON.stringify(picked.data));
      writeTextFileAdapter(opts.out, outJson);
    }
  } else if (picked.stateModified) {
    return rendered;
  } else if (input.sync.format === "json") {
    assertTokenCageCore("json", encodeUtf8(picked.syncFrame?.json ?? JSON.stringify(picked.data)).byteLength);
  } else if (!effectiveTty) {
    if (picked.verb === "status" && !opts.caps && !opts.attention && !opts.drift && !opts.quiet) {
      assertTokenCageCore("status", encodeUtf8(rendered).byteLength);
    } else if (
      picked.verb === "status" &&
      (opts.caps || opts.attention) &&
      (picked.syncFrame !== undefined || picked.presentation !== undefined)
    ) {
      assertTokenCageCore("caps", encodeUtf8(picked.syncFrame?.text ?? rendered).byteLength);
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
