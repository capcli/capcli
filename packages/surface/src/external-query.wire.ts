import { readInstanceConfig, readRuntimeMeta, redactSecrets } from "@capcli/engine";
import {
  DiagCode,
  type ExternalViewSpec,
  type JcsObject,
  TOKEN_CAGE,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  stripUndefined,
  unknownArrayOf,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { createKernelBusClient, ipcErrorCode } from "./bus-client.wire.js";
import { getActiveSupervisor } from "./server-supervisor.wire.js";
import { readActiveRegistryJson } from "./store.wire.js";
import type { VerbResult } from "./surface.types.js";
import { externalViewEntryCore, parseExternalViewTargetCore, resolveExternalViewSpecCore } from "./sync-entity-policy.core.js";
import { runEntitySyncCycle } from "./sync-entity.wire.js";
import type { CapcliTransportDeps } from "./transport.types.js";

/**
 * External `ViewServer` query path: `<provider>.<view>` routes through the
 * capability IPC bus (`query.route`), never SQLite. Surface validates and
 * redacts rows, scans for vault literals via io-server `vault.scan`
 * (plaintext never leaves io-server), computes `result_sha256` itself
 * (provider hashes are never trusted), and enforces the L3 token cage
 * through the dyffr sync cycle that mints the ViewSig frame.
 */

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

interface ProviderResult {
  readonly items: readonly JcsObject[];
  readonly pagination: { readonly has_more: boolean; readonly next_cursor: string | null };
  readonly read_epoch: number;
  readonly stale_snapshot: boolean;
  readonly degraded: boolean;
  readonly quarantined_count: number;
  readonly taint: "clean" | "untrusted";
}

function decodeProviderResult(raw: JcsObject, target: string): ProviderResult {
  const rawItems: unknown = raw["items"];
  const items = Array.isArray(rawItems) ? unknownArrayOf(raw["items"]).filter((item: unknown) => isJcsObject(item)) : undefined;
  if (items === undefined || (Array.isArray(rawItems) && items.length !== unknownArrayOf(raw["items"]).length))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `view provider ${target} returned non-object rows`,
      culprit: "engine",
      retryable: true,
    });
  const pagination = isJcsObject(raw["pagination"]) ? raw["pagination"] : {};
  return {
    items,
    pagination: {
      has_more: pagination["has_more"] === true,
      next_cursor: typeof pagination["next_cursor"] === "string" ? pagination["next_cursor"] : null,
    },
    read_epoch: typeof raw["read_epoch"] === "number" ? raw["read_epoch"] : 0,
    stale_snapshot: raw["stale_snapshot"] === true,
    degraded: raw["degraded"] === true,
    quarantined_count: typeof raw["quarantined_count"] === "number" ? raw["quarantined_count"] : 0,
    taint: raw["taint"] === "untrusted" ? "untrusted" : "clean",
  };
}

async function routeQuery(
  deps: CapcliTransportDeps,
  provider: string,
  view: string,
  scopeKey: string,
  params: JcsObject,
  minCommitSeq: number | undefined,
): Promise<JcsObject> {
  const supervisor = getActiveSupervisor(deps.stateDir);
  if (supervisor !== undefined) return supervisor.queryRoute(provider, view, scopeKey, params, minCommitSeq);
  const bus = createKernelBusClient(deps.stateDir);
  try {
    const result = await bus.queryRoute({
      provider,
      view,
      scope_key: scopeKey,
      params,
      ...(minCommitSeq !== undefined ? { min_commit_seq: minCommitSeq } : {}),
    });
    return stripUndefined({ ...result });
  } catch (err) {
    const code = ipcErrorCode(err);
    if (code !== undefined && code !== DiagCode.E_IO_UPSTREAM) throw err;
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `view provider ${provider} unavailable: ${err instanceof Error ? err.message : String(err)}; is capcli up?`,
      culprit: "engine",
      retryable: true,
    });
  }
}

async function assertNoVaultLeakViaIoServer(deps: CapcliTransportDeps, text: string): Promise<void> {
  const supervisor = getActiveSupervisor(deps.stateDir);
  const leaked =
    supervisor !== undefined
      ? (await supervisor.vaultScan(text)).leaked
      : (await createKernelBusClient(deps.stateDir).vaultScan({ text })).leaked;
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
  if (parsed === null)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid external view target ${target}`, culprit: "caller" });
  const registry = readActiveRegistryJson(deps.store);
  const spec: ExternalViewSpec = resolveExternalViewSpecCore(registry, target);
  const viewEntry = externalViewEntryCore(spec);
  assertFieldsKnownCore(target, input.sync.fields, viewEntry);
  const meta = readRuntimeMeta(deps.store);
  const config = readInstanceConfig(deps.store);
  const server = config.servers.find((entry) => entry.id === parsed.provider);
  const minCommitSeq = server?.read_after_write === true ? meta.commit_seq : undefined;
  const raw = await routeQuery(deps, parsed.provider, parsed.view, scopeKey, params, minCommitSeq);
  const provider = decodeProviderResult(raw, target);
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
    stale_snapshot: provider.stale_snapshot,
    degraded: provider.degraded,
    quarantined_count: provider.quarantined_count,
    taint: provider.taint,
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
    loadSnapshot: () => ({
      items: redactedItems,
      readEpoch: provider.read_epoch,
      viewSha256,
      resultSha256,
      pagination: provider.pagination,
    }),
    buildData: () => envelope,
  });
}
