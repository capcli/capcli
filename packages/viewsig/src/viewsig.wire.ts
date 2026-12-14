import {
  type CompiledEntityPolicy,
  type EntityRecord,
  type FieldsRegistry,
  type ParsedToken,
  type ViewSig,
  ViewSigError,
} from "@dyffr/contracts";

export function createFieldsRegistry(): FieldsRegistry {
  return { fields: [] };
}

export function parseToken(token: string): ParsedToken {
  const parts = token.split("|");
  return {
    scope: parts[0] ?? null,
    state: parts[1] ?? "",
    cas: parts[2] ?? "",
    viewSig: parts[3] ?? null,
  };
}

export async function assertScopeCompatible(input: {
  readonly tokenScope: string | null;
  readonly defaultReadScope: string;
  readonly expectedWriteScopeFilters: Readonly<Record<string, string>>;
  readonly expectedAuthzIdentity: string;
}): Promise<void> {
  if (input.tokenScope !== null && input.tokenScope !== input.defaultReadScope) {
    throw new ViewSigError("SCOPE_MISMATCH", `token scope ${input.tokenScope} does not cover ${input.defaultReadScope}`);
  }
}

export function assertVisible<E extends EntityRecord = EntityRecord>(
  policy: CompiledEntityPolicy<E>,
  _viewSig: ViewSig | null,
  probe: { readonly targetKey: string; readonly requiredFields: readonly string[] },
): void {
  const hidden = probe.requiredFields.filter((field) => policy.config.secret.includes(field));
  if (hidden.length > 0) throw new ViewSigError("FIELD_HIDDEN", `fields ${hidden.join(",")} are not visible for key ${probe.targetKey}`);
}
