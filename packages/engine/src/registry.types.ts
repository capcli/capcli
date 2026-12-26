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

export interface EngineRegistry extends Omit<RegistryJson, "bundle_sha256" | "cells" | "views" | "resources" | "external_views"> {
  readonly bundleSha256: string;
  readonly cells: Readonly<Record<string, EngineRegistryCell>>;
  readonly views: Readonly<Record<string, EngineRegistryView>>;
  readonly resources: Readonly<Record<string, EngineRegistryResource>>;
  readonly externalViews: Readonly<Record<string, ExternalViewSpec>>;
}
