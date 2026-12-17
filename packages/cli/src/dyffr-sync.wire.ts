import { readActiveBundle } from "@capcli/engine";
import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { type JsonObject, type TransportInvocationInput, ViewSigError } from "@dyffr/contracts";
import { parseToken } from "@dyffr/viewsig";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import type { VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore } from "./sync-cache.core";
import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, runSyncReadCycle } from "./sync-cache.wire";

function resolveRegisteredViewEntry(registryJson: string | null, viewId: string): RegistryViewEntry {
  return isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(registryJson, viewId);
}
export async function runQueryCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  verb: Extract<CapcliTransportVerb, "query" | "inspect">,
  viewId: string,
  inspectParams: JcsObject,
  principal: string,
  scopeKey: string,
): Promise<VerbResult> {
  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, viewId);
  const rawParams = input.args["params"];
  let explicitParams: JsonObject = {};
  if (typeof rawParams === "string") explicitParams = assertJcsObjectCore(parseJcs(rawParams));
  else if (isJcsObject(rawParams)) explicitParams = rawParams;
  const params: JsonObject = { ...inspectParams, ...explicitParams };
  const hasOut = input.args["out"] !== undefined || (input.headers?.["x-capcli-out"]?.length ?? 0) > 0;
  const viewOpts = {
    ...buildSyncViewOptionsCore(input.sync),
    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, hasOut),
  };
  const syncDb = openSyncCacheDb(deps.syncDb);
  try {
    const crypto = buildSyncCryptoProvider(deps.syncDb);
    const cycle = await runSyncReadCycle(
      {
        store: deps.store,
        stateDir: deps.stateDir,
        workspaceDir: deps.workspaceDir,
        viewId,
        params,
        scopeKey,
        principal,
        crypto,
        syncDb,
        activeBundleSha: meta.active_bundle_sha ?? "",
        view: viewOpts,
        sinceToken: input.sync.since,
        haveToken: input.sync.have,
      },
      viewEntry,
    );
    return {
      verb,
      stateModified: false,
      data: { view: viewId, view_sha256: cycle.viewSha256, pagination: { ...cycle.pagination } },
      entities: cycle.frame.renderEntities,
      syncFrame:
        cycle.frame.kind === "plan"
          ? undefined
          : { kind: cycle.frame.kind, token: cycle.frame.token, text: cycle.frame.text, json: cycle.frame.json },
      nextCommand: `capcli query ${viewId}`,
    };
  } finally {
    syncDb.close();
  }
}
export async function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  principal: string,
  scopeKey: string,
): Promise<{ readonly scopeKey: string; readonly expectedEpoch?: number | undefined }> {
  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const rawPayload = input.args["payload"];
  const payloadObj =
    typeof rawPayload === "string"
      ? isJcsObject(parseJcs(rawPayload))
        ? parseJcs(rawPayload)
        : {}
      : isJcsObject(rawPayload)
        ? rawPayload
        : {};
  const parsedRegistry =
    activeBundle !== null && isJcsObject(parseJcs(activeBundle.registry_json)) ? parseJcs(activeBundle.registry_json) : null;
  const tok = parseToken(input.sync.ifState ?? "");
  if (tok.scope === null || tok.scope.length === 0) {
    throw new ViewSigError("INVALID_TOKEN", "--if-state token missing scope");
  }
  const syncDb = openSyncCacheDb(deps.syncDb);
  try {
    const scopeMeta = syncDb.getScopeMeta(tok.scope);
    if (scopeMeta === null) {
      throw new ViewSigError("SCOPE_MISMATCH", `unknown scope ${tok.scope}`);
    }
    const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, scopeMeta.command);
    const targetKey = extractFenceTargetKeyCore(
      target,
      isJcsObject(payloadObj) ? payloadObj : {},
      viewEntry,
      isJcsObject(parsedRegistry) ? parsedRegistry : null,
    );
    const crypto = buildSyncCryptoProvider(deps.syncDb);
    await checkEmitIfState(
      tok,
      scopeMeta,
      viewEntry,
      principal,
      scopeKey,
      crypto,
      targetKey,
      viewEntry.fence_cols,
      String(meta.write_seq),
      syncDb,
    );
    return { scopeKey };
  } finally {
    syncDb.close();
  }
}
