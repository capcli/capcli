import type { BundleRow, EngineStoreHandle, RegistryJson, RuntimeMetaRow } from "@capcli/protocol";
import type { EngineRegistry } from "./driver.types.js";
import { parseEngineRegistryCore, parseRegistryJson } from "./registry.core.js";
import { cachedEngineRegistryAdapter, handleCaches } from "./sqlite-pool.adapter.js";
import { readAppliedBundle, readRuntimeMeta, seedRuntimeMeta } from "./sqlite-runtime-meta.wire.js";

export const readActiveRegistry = (store: EngineStoreHandle): EngineRegistry | null => {
  const { bundle } = readActiveBundle(store);
  return bundle !== null
    ? cachedEngineRegistryAdapter(store, bundle.bundle_sha256, () => parseEngineRegistryCore(bundle.registry_json))
    : null;
};

export const readActiveRegistryJson = (store: EngineStoreHandle): RegistryJson | null => {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) return null;
  const caches = handleCaches(store);
  if (!caches.registryJsonLoaded || caches.registryJsonValue === null) {
    caches.registryJsonValue = parseRegistryJson(bundle.registry_json);
    caches.registryJsonLoaded = true;
  }
  return caches.registryJsonValue as RegistryJson;
};

export const initRuntimeMeta = (store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void =>
  seedRuntimeMeta(store, instanceId, instanceConfigJson, 0);

export function readActiveBundle(store: EngineStoreHandle): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMeta(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null };
}

export function readActiveState(store: EngineStoreHandle): {
  readonly meta: RuntimeMetaRow;
  readonly bundle: BundleRow | null;
  readonly registry: EngineRegistry | null;
} {
  const { meta, bundle } = readActiveBundle(store);
  return { meta, bundle, registry: bundle !== null ? readActiveRegistry(store) : null };
}
