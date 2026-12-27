import { readInstanceConfig, readRuntimeMeta, redactSecrets } from "@capcli/engine";
import {
  DiagCode,
  type ExternalViewSpec,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  TOKEN_CAGE,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseExternalViewTargetCore,
  stripUndefined,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { createKernelBusClient, ipcErrorCode, readBusToken } from "./bus-client.wire.js";
import { readActiveRegistryJson } from "./store.wire.js";
import type { VerbResult } from "./surface.types.js";
import { externalViewEntryCore, resolveExternalViewSpecCore } from "./sync-entity-policy.core.js";
import { runEntitySyncCycle } from "./sync-entity.wire.js";
import type { CapcliTransportDeps } from "./transport.types.js";

interface ExternalQueryInput {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly target: string;
  readonly params: JsonObject;
  readonly principal: string;
  readonly scopeKey: string;
  readonly effectiveTty: boolean;
  readonly limit?: number | undefined;
}

async function routeQuery(deps: CapcliTransportDeps, req: QueryRouteRequest): Promise<QueryRouteResult> {
  if (deps.supervisor !== undefined) return deps.supervisor.queryRoute(req);
  try {
    return await createKernelBusClient(deps.stateDir, readBusToken(deps.stateDir)).queryRoute(req);
  } catch (err) {
    const code = ipcErrorCode(err);
    if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM) throw err;
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `view provider ${req.provider} unavailable: ${err instanceof Error ? err.message : String(err)}; is capcli up?`,
      culprit: "engine",
      retryable: true,
    });
  }
}

async function assertNoVaultLeakViaIoServer(deps: CapcliTransportDeps, text: string): Promise<void> {
  const leaked =
    deps.supervisor !== undefined
      ? (await deps.supervisor.vaultScan(text)).leaked
      : (await createKernelBusClient(deps.stateDir, readBusToken(deps.stateDir)).vaultScan({ text })).leaked;
  if (leaked)
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: "external view rows contain a vault secret literal; quarantined by surface leak scan",
      culprit: "engine",
    });
}

export async function runExternalQueryCycle(cycle: ExternalQueryInput): Promise<VerbResult> {
  const { deps, input, target, params, principal, scopeKey, effectiveTty } = cycle;
  const parsed = parseExternalViewTargetCore(target);
  if (parsed === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid external view target ${target}`, culprit: "caller" });
  const registry = readActiveRegistryJson(deps.store);
  const spec: ExternalViewSpec = resolveExternalViewSpecCore(registry, target);
  const viewEntry = externalViewEntryCore(spec);
  assertFieldsKnownCore(target, input.sync.fields, viewEntry);
  const meta = readRuntimeMeta(deps.store);
  const config = readInstanceConfig(deps.store);
  const server = config.servers.find((entry) => entry.id === parsed.provider);
  const minCommitSeq = server?.read_after_write === true ? meta.commit_seq : undefined;
  const req: QueryRouteRequest = {
    provider: parsed.provider,
    view: parsed.view,
    scope_key: scopeKey,
    params,
    ...(spec.taint_policy === "clean_only" ? { max_taint: "clean" as const } : {}),
    ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    ...(cycle.limit !== undefined ? { limit: cycle.limit } : {}),
    ...(input.sync.after !== undefined ? { cursor: input.sync.after } : {}),
  };
  const provider = await routeQuery(deps, req);
  if (req.max_taint === "clean" && provider.taint === "untrusted")
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `view ${target} returned untrusted taint above max_taint clean`,
      culprit: "engine",
    });
  const redactedItems = provider.items.map((item) => {
    const redacted = redactSecrets(item, spec.row);
    return isJcsObject(redacted) ? redacted : item;
  });
  await assertNoVaultLeakViaIoServer(deps, canonicalizeJcs(redactedItems));
  const resultSha256 = sha256Hex(canonicalizeJcs(redactedItems));
  const viewSha256 = sha256Hex(canonicalizeJcs(stripUndefined({ ...spec, sim_mock: undefined })));
  const envelope: JcsObject = {
    view: target,
    view_sha256: viewSha256,
    result_sha256: resultSha256,
    read_epoch: provider.read_epoch,
    pagination: { ...provider.pagination },
  };
  return runEntitySyncCycle(deps, input, {
    verb: "query",
    viewId: target,
    viewEntry,
    params,
    principal,
    scopeKey,
    writeSeq: meta.write_seq,
    effectiveTty,
    activeBundleSha: meta.active_bundle_sha ?? "",
    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
    nextCommand: `capcli query ${target}`,
    loadSnapshot: async () => ({
      items: redactedItems,
      readEpoch: provider.read_epoch,
      viewSha256,
      resultSha256,
      pagination: provider.pagination,
      taint: provider.taint,
      degraded: provider.degraded === true,
      quarantined_count: provider.quarantined_count ?? 0,
      stale_snapshot: provider.stale_snapshot === true,
    }),
    buildData: () => envelope,
  });
}
