import type { RegistryViewEntry } from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord, JsonObject, JsonValue, ScopeMetadata } from "@dyffr/contracts";

const FIELD_CLASS_KEYS: Readonly<Record<string, "identity" | "volatile" | "secret" | "noise">> = {
  identity: "identity",
  volatile: "volatile",
  secret: "secret",
  noise: "noise",
};

function pushFieldClass(
  target: { readonly identity: string[]; readonly volatile: string[]; readonly secret: string[]; readonly noise: string[] },
  fieldClass: "identity" | "volatile" | "secret" | "noise",
  name: string,
): void {
  if (fieldClass === "identity") target.identity.push(name);
  if (fieldClass === "volatile") target.volatile.push(name);
  if (fieldClass === "secret") target.secret.push(name);
  if (fieldClass === "noise") target.noise.push(name);
}

function partitionColumns(entry: RegistryViewEntry): {
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
} {
  const identity: string[] = [];
  const volatile: string[] = [];
  const secret: string[] = [];
  const noise: string[] = [];
  for (const col of entry.columns) {
    const fieldClass = FIELD_CLASS_KEYS[col.field_class];
    if (fieldClass !== undefined) pushFieldClass({ identity, volatile, secret, noise }, fieldClass, col.name);
  }
  return { identity, volatile, secret, noise };
}

export function compileEntityPolicyConfigCore(entry: RegistryViewEntry): EntityPolicyConfig<EntityRecord> {
  const parts = partitionColumns(entry);
  return {
    key: entry.key_col,
    identity: parts.identity,
    volatile: parts.volatile,
    secret: parts.secret,
    noise: parts.noise,
  };
}

export function buildScopeMetadataCore(input: {
  readonly scope: string;
  readonly command: string;
  readonly filters: JsonValue;
  readonly principal: string;
  readonly schemaHash: string;
}): ScopeMetadata {
  return {
    scope: input.scope,
    command: input.command,
    canonical_filters: input.filters,
    authz_identity: input.principal,
    schema_hash: input.schemaHash,
  };
}

export function buildAuthzIdentityCore(principal: string, scopeKey: string): { readonly principal: string; readonly scope: string } {
  return { principal, scope: scopeKey };
}

export function isBaselineStaleCore(
  record: { readonly readEpoch: number; readonly bundleSha: string },
  current: { readonly readEpoch: number; readonly activeBundleSha: string },
): boolean {
  return record.readEpoch !== current.readEpoch || record.bundleSha !== current.activeBundleSha;
}

export function buildCachedRecordCore(input: {
  readonly scope: string;
  readonly stateDigest: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly readEpoch: number;
  readonly bundleSha: string;
}): {
  readonly scope: string;
  readonly stateDigest: string;
  readonly cas: string;
  readonly entities: readonly EntityRecord[];
  readonly readEpoch: number;
  readonly bundleSha: string;
} {
  return { ...input };
}

export function buildQueryFiltersCore(viewId: string, scopeKey: string): JsonObject {
  return { view: viewId, scope_key: scopeKey };
}

export function pickCommandArgsCore(viewId: string, sync: { readonly since?: string | undefined }): JsonObject {
  return { view: viewId, since: sync.since ?? null };
}
