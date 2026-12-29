import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  DiagCode,
  type JcsObject,
  type JcsValue,
  createCapcliError,
  optNum,
  optStr,
  parseSignalTarget,
  reqStr,
  toJcsValue,
} from "@capcli/protocol";
import { commitCutoverAtomic } from "./cutover-commit.wire.js";
import { admitSignal } from "./dispatch-admit.wire.js";
import { requireRegistryMessageSpecCore } from "./dispatch-shared.core.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";
import { readWebhookPermit } from "./permit-table.wire.js";
import { assertPermitRowActiveCore } from "./permit.core.js";
import { readAppliedBundle, readRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

export async function defaultBundleSwap(
  store: EngineStore,
  entries: Map<string, ServerEntry>,
  now: () => number,
  req: BundleSwapRequest,
  mirror?: MirrorBinding,
): Promise<BundleSwapResponse> {
  const meta = readRuntimeMeta(store);
  const applied = readAppliedBundle(store, req.bundle_sha256);
  if (applied === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle.swap target ${req.bundle_sha256} is not an applied bundle; governance must stage it first`,
      culprit: "caller",
    });
  const result = await commitCutoverAtomic(
    store,
    {
      bundle: {
        bundle_sha256: applied.bundle_sha256,
        registry_json: applied.registry_json,
        contracts_dts: applied.contracts_dts,
        artifacts_zst: applied.artifacts_zst,
      },
      expected_base_sha: meta.active_bundle_sha,
      cell_upgrades: [],
      signal_upgrades: [],
      cell_indexes: {},
      cell_schema_vers: {},
      max_indexes: 0,
      now_ms: now(),
    },
    { direction: req.direction, schemaHash: req.schema_hash },
    mirror,
  );
  for (const [id, entry] of entries) {
    if (entry.config.kind === "view" || entry.config.kind === "sql_view") entries.set(id, { ...entry, status: "rebuilding" });
  }
  return {
    commit_seq: result.commitSeq,
    from_sha: result.fromSha,
    to_sha: req.bundle_sha256,
    direction: req.direction,
    schema_hash: req.schema_hash,
  };
}

export async function webhookAdmitMethod(
  store: EngineStore,
  params: JcsObject,
  engineOptions: EngineHandleOptions,
  now: () => number,
): Promise<JcsValue> {
  const resourceId = reqStr(params, "resource_id");
  const target = reqStr(params, "target");
  const nowMs = optNum(params, "now_ms") ?? now();
  const permit = assertPermitRowActiveCore(readWebhookPermit(store, resourceId), "webhook permit", nowMs);
  const msgSpec = requireRegistryMessageSpecCore(
    readActiveRegistry(store),
    parseSignalTarget(target),
    `webhook.admit target ${target} has no registry message schema`,
  );
  const dedupKey = optStr(params, "dedup_key");
  const admitted = await admitSignal(
    store,
    {
      target,
      payload: params["payload"] ?? null,
      schema: msgSpec.schema,
      permit_id: permit.id,
      signal_id: reqStr(params, "signal_id"),
      taint: "untrusted",
      require_clean: msgSpec.require_clean,
      scope_key: reqStr(params, "scope_key"),
      ...(dedupKey !== undefined ? { dedup_key: dedupKey, dedup_global: true } : {}),
    },
    nowMs,
    engineOptions,
  );
  return toJcsValue(admitted);
}
