import {
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type TurnViewData,
  type ViewDefinition,
  type ViewFenceSpec,
  canonicalizeJcs,
  createCapcliError,
} from "@capcli/protocol";
import { sha256HexAdapter } from "./crypto.adapter.js";
import { buildFenceViewDefCore } from "./dispatch-admission.core.js";
import type { ClaimedPrefetchRequest } from "./driver.types.js";
import type { EngineRegistry } from "./engine-registry.types.js";
import { readOptionalFileTextAdapter } from "./fs-safe.adapter.js";
import { utf8ByteLengthAdapter } from "./runtime.adapter.js";
import { computeViewResultHashCore } from "./view.core.js";
import { executeViewQuery } from "./view.wire.js";

export function executeTurnPrefetches(
  store: EngineStoreHandle,
  scopeKey: string,
  prefetchDefs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Readonly<Record<string, TurnViewData>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = executeViewQuery(store, req.def, { scopeKey, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8ByteLengthAdapter(canonicalizeJcs(entry));
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError("E_PREFETCH_OVERFLOW", `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", totalBytes, maxPrefetchBytes);
    }
    out[req.slot] = entry;
  }
  return out;
}

export const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: EngineRegistry | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(Object.entries(registry?.views ?? {}).map(([id, v]) => [id, v.secretCols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of Object.entries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = {
      ...view,
      items: view.items.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !secretCols.has(k)))),
    };
  }
  return canonicalizeJcs(redacted);
};

export function resolveFenceViewSha(
  store: EngineStoreHandle,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: EngineRegistry | null,
): string {
  const viewId = viewFence.view_id;
  const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`) ?? null;
  if (sql === null || sql.length === 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", `no sql resolvable for fence view ${viewId}`, "caller");
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = executeViewQuery(store, def, { scopeKey, params: viewFence.params, afterKey: win?.after_key, cutKey: win?.cut_key });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of Object.entries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols, sha256HexAdapter);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: EngineRegistry | null): ((viewId: string) => ViewDefinition | null) =>
  (viewId: string) => {
    const sql = readOptionalFileTextAdapter(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };
