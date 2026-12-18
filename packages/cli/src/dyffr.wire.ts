import { recordDenialAndCheckThrash } from "@capcli/governance";
import { CapcliDomainError, FROZEN_LIMITS, type SourceArchive, createCapcliError } from "@capcli/protocol";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeBase64Core } from "./archive.core";
import { executeTransportCommand } from "./dyffr-dispatch.wire";
import {
  TRANSPORT_CAPABILITIES,
  buildSyncDbConfigCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
} from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import { buildTransportCommandsCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, pickJsonFieldCore, utf8ByteLenCore } from "./format.core";
import { writeBinaryFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { extractErrorInfoAdapter, newTraceIdAdapter, nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

export function buildTransportDeps(
  store: CapcliTransportDeps["store"],
  ctx: SurfaceContext,
  headers: Readonly<Record<string, string>>,
  isTty: boolean,
  remoteMode = false,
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
    remoteMode,
  };
}

export function createCapcliTransportApp(deps: CapcliTransportDeps): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: (input) => invokeCapcliTransport(deps, input),
  };
}

function recordDenialThrash(
  deps: CapcliTransportDeps,
  permitId: string | undefined,
  input: TransportInvocationInput,
  error: CapcliDomainError,
): CapcliDomainError {
  const code = error.diagnostic.code;
  if (permitId === undefined) return error;
  if (code !== "E_CONTRACT_VIOLATION" && code !== "E_SCOPE_DENIED" && code !== "E_TAINT_REJECTED") return error;
  const target = typeof input.args["target"] === "string" ? input.args["target"] : input.command;
  const thrash = recordDenialAndCheckThrash(deps.store, permitId, target, code, nowMsCliAdapter());
  return thrash.blocked ? createCapcliError("E_THRASH_COOLDOWN", `permit ${permitId} paused after repeated denials`, "caller") : error;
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
      opts.pick !== undefined ? { ...result, syncFrame: undefined, data: { picked: pickJsonFieldCore(pickSource, opts.pick) } } : result;
    const normalized = opts.quiet && picked.syncFrame !== undefined ? { ...picked, syncFrame: { ...picked.syncFrame, text: "" } } : picked;
    const rendered = renderTransportOutput(normalized, opts, input, effectiveTty, deps.remoteMode === true);
    return { result: buildTransportOkResultCore(normalized, rendered), clientFiles: normalized.clientFiles };
  } catch (error) {
    const info = extractErrorInfoAdapter(error);
    const failure = classifyErrorInstanceCore(info.err, info.message, info.isViewSig, info.viewSigCode);
    if (info.err instanceof CapcliDomainError) {
      const finalErr = recordDenialThrash(deps, authRef.permitId, input, info.err);
      const finalInfo = extractErrorInfoAdapter(finalErr);
      return {
        result: mapTransportFailureCore(
          classifyErrorInstanceCore(finalInfo.err, finalInfo.message, finalInfo.isViewSig, finalInfo.viewSigCode),
          traceId,
        ),
      };
    }
    return { result: mapTransportFailureCore(failure, traceId) };
  }
}

async function invokeCapcliTransport(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  remoteArchive?: SourceArchive,
): Promise<TransportInvocationResult> {
  return (await invokeCapcliTransportWithFiles(deps, input, remoteArchive)).result;
}

function renderTransportOutput(
  picked: VerbResult,
  opts: VerbCommandOptions,
  input: TransportInvocationInput,
  effectiveTty: boolean,
  remoteMode: boolean,
): string {
  const rendered = opts.quiet || picked.syncFrame !== undefined ? "" : formatControlResultCore(picked, effectiveTty, stringWidthAdapter);
  const outFile = opts.out;
  if (!remoteMode && picked.clientFiles !== undefined) {
    for (const [relPath, b64] of Object.entries(picked.clientFiles)) {
      writeBinaryFileAdapter(relPath, decodeBase64Core(b64));
    }
  }
  if (!remoteMode && outFile !== undefined && outFile.length > 0) {
    writeTextFileAdapter(outFile, JSON.stringify(picked.data));
  } else if (input.sync.format === "json") {
    assertTokenCageCore("json", utf8ByteLenCore(picked.syncFrame?.json ?? JSON.stringify(picked.data)));
  } else if (picked.verb === "status" && (opts.caps || opts.attention) && picked.syncFrame !== undefined) {
    assertTokenCageCore("caps", utf8ByteLenCore(picked.syncFrame.text));
  } else if (
    picked.verb === "query" ||
    picked.verb === "inspect" ||
    ((picked.verb === "emit" || (picked.verb === "status" && opts.drift)) && picked.syncFrame !== undefined)
  ) {
    assertTokenCageCore("leaf", utf8ByteLenCore(picked.syncFrame?.text ?? rendered));
  }
  return rendered;
}
