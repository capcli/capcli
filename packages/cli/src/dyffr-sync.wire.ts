import { readActiveBundle } from "@capcli/engine";
import type { CapcliTransportVerb, JcsObject, RegistryViewEntry } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { getDefaultViewEntryCore, isDefaultViewIdCore } from "./default-views.core";
import { assertJcsObjectCore, buildSyncViewOptionsCore, enforceHeadlessBudgetCore, extractFenceTargetKeyCore } from "./dyffr.core";
import type { CapcliTransportDeps } from "./dyffr.types";
import type { VerbResult } from "./surface.types";
import { extractRegistryViewEntryCore, resolveIfStateViewMetaCore } from "./sync-cache.core";
import { buildSyncCryptoProvider, checkEmitIfState, openSyncCacheDb, resolveDyffrHmac, runSyncReadCycle } from "./sync-cache.wire";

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
  const viewOpts = {
    ...buildSyncViewOptionsCore(input.sync),
    budget: enforceHeadlessBudgetCore(input.sync.budget, deps.isTty, input.args["out"] !== undefined),
  };
  const syncDb = openSyncCacheDb(deps.syncDb);
  try {
    const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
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
export function checkEmitPreFlight(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  principal: string,
  scopeKey: string,
): { readonly scopeKey: string; readonly expectedEpoch: number } {
  const { meta, bundle: activeBundle } = readActiveBundle(deps.store);
  const target = typeof input.args["target"] === "string" ? input.args["target"] : "";
  const metaView = resolveIfStateViewMetaCore(input.sync.ifState ?? "", target);
  const viewEntry = resolveRegisteredViewEntry(activeBundle?.registry_json ?? null, metaView.viewId);
  const targetKey = extractFenceTargetKeyCore(target);
  const crypto = buildSyncCryptoProvider(resolveDyffrHmac(deps.syncDb));
  const expectedEpoch = checkEmitIfState(
    input.sync.ifState ?? "",
    metaView.viewId,
    viewEntry,
    principal,
    scopeKey,
    crypto,
    targetKey,
    metaView.requiredFields,
    String(meta.write_seq),
  );
  return { scopeKey, expectedEpoch };
}
