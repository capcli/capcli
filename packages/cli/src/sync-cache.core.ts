import type { RegistryViewEntry } from "@capcli/protocol";
import type { EntityPolicyConfig, EntityRecord, JsonObject } from "@dyffr/contracts";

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
    const fieldClass = col.field_class;
    if (fieldClass === "identity") identity.push(col.name);
    if (fieldClass === "volatile") volatile.push(col.name);
    if (fieldClass === "secret") secret.push(col.name);
    if (fieldClass === "noise") noise.push(col.name);
  }
  return { identity, volatile, secret, noise };
}

export function buildAuthzIdentityCore(principal: string, scopeKey: string): { readonly principal: string; readonly scope: string } {
  return { principal, scope: scopeKey };
}

export function buildQueryFiltersCore(viewId: string, scopeKey: string): JsonObject {
  return { view: viewId, scope_key: scopeKey };
}
