import type {
  CellConcurrency,
  CellMessageManifest,
  CellSubscribeManifest,
  PrefetchBindingSpec,
  RegistryJson,
  RegistryViewColumn,
  RegistryViewParam,
  ResourceSpec,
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
}

export interface EngineRegistryView {
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params?: readonly RegistryViewParam[] | undefined;
  readonly columns: readonly RegistryViewColumn[];
  readonly fenceCols: readonly string[];
  readonly volatileCols: readonly string[];
  readonly secretCols: readonly string[];
  readonly rootOnly: boolean;
}

export interface ResolvedViewEntry extends EngineRegistryView {
  readonly id: string;
  readonly sql: string;
}

export interface EngineRegistryResource {
  readonly vaultRefs: readonly VaultRef[];
  readonly operations: ResourceSpec["operations"];
}

/**
 * The single parsed registry form: RegistryJson limits/blobs ride along
 * unchanged; bundle sha and cell/view/resource entries are camelCase
 * projections, so no second RegistryJson cache exists.
 */
export interface EngineRegistry extends Omit<RegistryJson, "bundle_sha256" | "cells" | "views" | "resources"> {
  readonly bundleSha256: string;
  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
  readonly views: Readonly<Record<string, EngineRegistryView>>;
  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
}
