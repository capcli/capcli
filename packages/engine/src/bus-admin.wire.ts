import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  DiagCode,
  type JcsObject,
  type JcsValue,
  createCapcliError,
  parseSignalTarget,
  toJcsValue,
} from "@capcli/protocol";
import { numParamCore, optStrParamCore, strParamCore } from "./bus.core.js";
import { admitSignal } from "./dispatch-admit.wire.js";
import type { EngineHandleOptions } from "./driver.types.js";
import { insertBundleChangedInTxn } from "./journal.wire.js";
import { readWebhookPermit } from "./permit-table.wire.js";
import { assertPermitRowActiveCore } from "./permit.core.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
import { bumpCommitSeq, inImmediateTxn } from "./store-txn.core.js";
import type { EngineStore, ServerEntry } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

export async function defaultBundleSwap(
  store: EngineStore,
  entries: Map<string, ServerEntry>,
  now: () => number,
  req: BundleSwapRequest,
): Promise<BundleSwapResponse> {
  const meta = readRuntimeMeta(store);
  const applied = inImmediateTxn(store, (db) => {
    const exists = db.get<{ bundle_sha256: string }>("SELECT bundle_sha256 FROM applied_bundles WHERE bundle_sha256 = ? LIMIT 1", [
      req.bundle_sha256,
    ]);
    if (exists === null)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle.swap target ${req.bundle_sha256} is not an applied bundle; governance must stage it first`,
        culprit: "caller",
      });
    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + 1 WHERE id = 1", [req.bundle_sha256]);
    const commitSeq = bumpCommitSeq(db);
    insertBundleChangedInTxn(
      db,
      commitSeq,
      { fromSha: meta.active_bundle_sha, toSha: req.bundle_sha256, direction: req.direction, schemaHash: req.schema_hash },
      now(),
    );
    return commitSeq;
  });
  for (const [id, entry] of entries) {
    if (entry.config.kind === "view" || entry.config.kind === "sql_view") entries.set(id, { ...entry, status: "rebuilding" });
  }
  return {
    commit_seq: applied,
    from_sha: meta.active_bundle_sha,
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
  const resourceId = strParamCore(params, "resource_id");
  const target = strParamCore(params, "target");
  const nowMs = numParamCore(params, "now_ms", now());
  const permit = assertPermitRowActiveCore(readWebhookPermit(store, resourceId), "webhook permit", nowMs);
  const parsed = parseSignalTarget(target);
  const msgSpec = parsed.kind === "cell" ? readActiveRegistry(store)?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
  if (msgSpec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `webhook.admit target ${target} has no registry message schema`,
      culprit: "caller",
    });
  const dedupKey = optStrParamCore(params, "dedup_key");
  const admitted = await admitSignal(
    store,
    {
      target,
      payload: params["payload"] ?? null,
      schema: msgSpec.schema,
      permit_id: permit.id,
      signal_id: strParamCore(params, "signal_id"),
      taint: "untrusted",
      require_clean: msgSpec.require_clean,
      scope_key: strParamCore(params, "scope_key"),
      ...(dedupKey !== undefined ? { dedup_key: dedupKey, dedup_global: true } : {}),
    },
    nowMs,
    engineOptions,
  );
  return toJcsValue(admitted);
}
