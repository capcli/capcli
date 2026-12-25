import { readRuntimeMeta } from "@capcli/engine";
import {
  DiagCode,
  type JcsObject,
  type RegistryJson,
  type SyncFrameShape,
  assertJcsObject,
  createCapcliError,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import { readPayloadText } from "@capcli/runtime";
import { type ScopeMetadata, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
import { parseToken } from "@dyffr/viewsig";
import { extractFenceTargetKeyCore } from "./fence-key.core.js";
import { runQueryCycle } from "./query-sync.wire.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { checkEmitIfState } from "./sync-emit.wire.js";
import { resolveRegisteredViewEntryCore, scalarFenceColsCore } from "./sync-entity-policy.core.js";
import { extractScopeParamsCore } from "./sync-scope-meta.core.js";
import type { CapcliTransportDeps, EmitPreFlightResult } from "./transport.types.js";
import { executeWorkspaceView } from "./view-exec.wire.js";

function resolveEmitFencePayload(input: {
  readonly rawPayload: JcsObject[string] | undefined;
  readonly fixtureName: JcsObject[string] | undefined;
  readonly target: string;
  readonly workspaceDir: string;
  readonly registry: RegistryJson | null;
  readonly remote: boolean;
}): JcsObject {
  const { rawPayload, fixtureName, target, workspaceDir, registry, remote } = input;
  if (typeof rawPayload === "string" && rawPayload.length > 0) {
    if (remote && rawPayload.startsWith("@")) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "remote emit cannot reference server @file payloads",
        culprit: "caller",
      });
    }
    const text = rawPayload.startsWith("@") ? readPayloadText(rawPayload.slice(1), workspaceDir) : rawPayload;
    return assertJcsObject(parseJcs(text));
  }
  if (isJcsObject(rawPayload)) return rawPayload;
  return resolveFixtureFencePayload(fixtureName, target, registry);
}

function resolveFixtureFencePayload(fixtureName: JcsObject[string] | undefined, target: string, registry: RegistryJson | null): JcsObject {
  if (typeof fixtureName !== "string" || registry === null || target.length === 0) return {};
  const parsedTarget = parseSignalTarget(target);
  if (parsedTarget.kind !== "cell") return {};
  const hit = registry.cells[parsedTarget.cellId]?.fixtures.find((f) => f.name === fixtureName);
  if (hit === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown fixture ${fixtureName} on ${parsedTarget.cellId}` });
  return isJcsObject(hit.payload) ? hit.payload : {};
}

export async function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  principal: string,
  scopeKey: string,
): Promise<EmitPreFlightResult> {
  const meta = readRuntimeMeta(deps.store);
  const registry = readActiveRegistryJson(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const payloadObj = resolveEmitFencePayload({
    rawPayload: input.args["payload"],
    fixtureName: input.args["fixture"],
    target,
    workspaceDir: deps.workspaceDir,
    registry,
    remote: deps.mode === "remote",
  });
  const tok = parseToken(input.sync.ifState ?? "");
  if (tok === null) throw new ViewSigError("INVALID_TOKEN", "--if-state token is not a valid view signature token");
  const scope = tok.scope;
  if (scope === null || scope.length === 0) {
    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
  }
  const syncDb = deps.syncDbHandle;
  const scopeMeta = syncDb.getScopeMeta(scope);
  if (scopeMeta === null) {
    throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${scope}`);
  }
  if (scopeMeta.command === "caps" || scopeMeta.command === "turns") {
    throw new ViewSigError("SCOPE_MISMATCH", `${scopeMeta.command} token cannot be used as --if-state fence`);
  }
  const viewEntry = resolveRegisteredViewEntryCore(registry, scopeMeta.command);
  const targetKey = extractFenceTargetKeyCore(target, payloadObj, viewEntry, registry);
  const scopedParams = extractScopeParamsCore(scopeMeta);
  return checkEmitIfState({
    session: {
      protocolVer: deps.syncDb.protocolVer,
      principal,
      scopeKey,
      crypto: buildSyncCryptoProvider(deps.syncDbHandle),
      syncDb,
      activeBundleSha: meta.active_bundle_sha ?? "",
    },
    tok,
    scopeMeta,
    entry: viewEntry,
    params: scopedParams,
    targetKey,
    requiredFields: scalarFenceColsCore(viewEntry),
    currentCas: String(meta.write_seq),
    loadSnapshot: () => {
      const snap = executeWorkspaceView({
        store: deps.store,
        stateDir: deps.stateDir,
        viewId: scopeMeta.command,
        scopeKey,
        params: scopedParams,
        entry: viewEntry,
        afterKey: tok.viewSig?.afterKey,
        activeBundleSha: meta.active_bundle_sha,
      });
      return {
        items: snap.items,
        readEpoch: snap.readEpoch,
        viewSha256: snap.envelope.view_sha256,
        resultSha256: snap.envelope.result_sha256,
        pagination: snap.envelope.pagination,
      };
    },
  });
}

export async function runPostEmitSyncFrame(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly scopeMeta: ScopeMetadata;
  readonly principal: string;
  readonly scopeKey: string;
  readonly effectiveTty: boolean;
}): Promise<{ readonly syncFrame: SyncFrameShape | undefined; readonly entities: readonly JcsObject[] | undefined }> {
  const { deps, input, scopeMeta, principal, scopeKey, effectiveTty } = args;
  const viewId = scopeMeta.command;
  const nextInput: TransportInvocationInput = {
    ...input,
    args: { ...(input.args["out"] !== undefined ? { out: input.args["out"] } : {}), params: extractScopeParamsCore(scopeMeta) },
    sync: { ...input.sync, since: input.sync.ifState, ifState: undefined },
  };
  const cycle = await runQueryCycle({
    deps,
    input: nextInput,
    verb: "query",
    viewId,
    inspectParams: {},
    principal,
    scopeKey,
    effectiveTty,
  });
  return { syncFrame: cycle.syncFrame, entities: cycle.entities };
}
