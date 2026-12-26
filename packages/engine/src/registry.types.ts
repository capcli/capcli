import type {
  CellConcurrency,
  CellMessageManifest,
  CellSubscribeManifest,
  EngineRegistryView,
  ExternalViewSpec,
  PrefetchBindingSpec,
  RegistryJson,
  ResourceSpec,
  SchemaMetaMap,
  SchemaNode,
  TransitionPair,
  VaultRef,
} from "@capcli/protocol";

/**
 * Parsed-registry types, split from driver.types so store.types can name
 * EngineRegistry (its cache slot) without a driver<->store import cycle:
 * this module depends only on protocol.
 */
export interface EngineRegistryCell {
  readonly schemaVer: number;
  readonly concurrency: CellConcurrency;
  readonly requiredRights: readonly string[];
  readonly stateSchema: SchemaNode | null;
  readonly transitions: Readonly<Record<string, readonly TransitionPair[]>>;
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
  readonly prefetch: Readonly<Record<string, PrefetchBindingSpec>>;
  readonly turnBudgetCeiling: number | null;
  readonly meta?: SchemaMetaMap | undefined;
}

export interface EngineRegistryResource {
  readonly vaultRefs: readonly VaultRef[];
  readonly operations: ResourceSpec["operations"];
  readonly rateLimit: { readonly callsPerMin: number; readonly callsPerMonth: number };
}

/**
 * The single parsed registry form: RegistryJson limits/blobs ride along
 * unchanged; bundle sha and cell/view/resource entries are camelCase
 * projections, so no second RegistryJson cache exists.
 */
export interface EngineRegistry extends Omit<RegistryJson, "bundle_sha256" | "cells" | "views" | "resources" | "external_views"> {
  readonly bundleSha256: string;
  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
  readonly views: Readonly<Record<string, EngineRegistryView>>;
  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
  /** External view specs keyed `<provider>.<view>`; empty when bundle declares none. */
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
}
