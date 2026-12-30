import type { BundleRow, InstanceConfig, RegistryJson, RuntimeMetaRow } from "@capcli/protocol";
import { CapcliDomainError, DiagCode, createCapcliError, sha256HexPure } from "@capcli/protocol";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";

import { parseRegistryJsonCore } from "./registry.core.js";
import { readAppliedBundle, readRuntimeMeta, seedRuntimeMeta } from "./store-meta.wire.js";
import type { EngineStore } from "./store.types.js";

export function cachedRegistry(store: EngineStore, registryJson: string | null, expectedBundleSha?: string | null): RegistryJson | null {
  if (registryJson === null) return null;
  const cacheKey = sha256HexPure(registryJson);
  const hit = store.caches.registry.get(cacheKey);
  const parsed = hit ?? parseRegistryJsonCore(registryJson);
  if (expectedBundleSha !== undefined && expectedBundleSha !== null && parsed.bundle_sha256 !== expectedBundleSha)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `registry bundle sha mismatch: registry declares ${parsed.bundle_sha256}, active bundle is ${expectedBundleSha}`,
      culprit: "engine",
    });
  if (hit === undefined) {
    if (store.caches.registry.size >= 4) store.caches.registry.clear();
    store.caches.registry.set(cacheKey, parsed);
  }
  return parsed;
}

export const readActiveRegistry = (store: EngineStore): RegistryJson | null => {
  const { bundle } = readActiveBundle(store);
  return cachedRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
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
  readonly registry: RegistryJson | null;
} {
  const { meta, bundle } = readActiveBundle(store);
  return { meta, bundle, registry: bundle !== null ? readActiveRegistry(store) : null };
}

export const readInstanceConfig = (store: EngineStore): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export const readStoreCommitSeq = (store: EngineStore): number => readRuntimeMeta(store).commit_seq;

export function parseStagedRegistryJson(rawJson: string, expectedBundleSha: string): RegistryJson {
  const registry = parseRegistryJsonCore(rawJson);
  if (registry.bundle_sha256 !== expectedBundleSha)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `bundle sha mismatch for ${expectedBundleSha}`,
      culprit: "engine",
    });
  return registry;
}

export function latchMirrorFenceOnError(store: EngineStore, err: unknown): void {
  if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MIRROR_FENCED) store.caches.markMirrorFenced();
}
