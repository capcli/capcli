import type { BundleRow, RuntimeMetaRow } from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore } from "./registry.core.js";
import { readAppliedBundle, readRuntimeMeta, seedRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore } from "./store.types.js";

export function cachedEngineRegistry(store: EngineStore, registryJson: string | null, key?: string | null): EngineRegistry | null {
  if (registryJson === null) return null;
  const cacheKey = key ?? registryJson;
  const hit = store.caches.registry.get(cacheKey);
  if (hit !== undefined) return hit;
  const parsed = parseEngineRegistryCore(registryJson);
  if (store.caches.registry.size >= 4) store.caches.registry.clear();
  store.caches.registry.set(cacheKey, parsed);
  return parsed;
}

export const readActiveRegistry = (store: EngineStore): EngineRegistry | null => {
  const { bundle } = readActiveBundle(store);
  return cachedEngineRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
};

export const initRuntimeMeta = (store: EngineStore, instanceId: string, instanceConfigJson: string): void =>
  seedRuntimeMeta(store, instanceId, instanceConfigJson, 0);

export function readActiveBundle(store: EngineStore): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMeta(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null };
}

export function readActiveState(store: EngineStore): {
  readonly meta: RuntimeMetaRow;
  readonly bundle: BundleRow | null;
  readonly registry: EngineRegistry | null;
} {
  const { meta, bundle } = readActiveBundle(store);
  return { meta, bundle, registry: bundle !== null ? readActiveRegistry(store) : null };
}
