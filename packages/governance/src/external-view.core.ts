import {
  DiagCode,
  type Diagnostic,
  type ExternalViewSpec,
  type JcsObject,
  type SchemaNode,
  type TaintPolicy,
  assertClosedKeys,
  assertEntityId,
  createCapcliError,
  createDiagnostic,
  decodeSchemaNodeCore,
  isArrayOf,
  isJcsObject,
  objectEntries,
  pickOneOf,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";

/**
 * Single governance validator/decoder for `ExternalViewSpec` descriptors
 * declared in `contracts/views/*.ts`. Pure and offline: decoding a staged
 * descriptor never spawns a provider binary; the provider is only ever
 * reached at query time through the kernel bus.
 */

const TAINT_POLICIES: readonly TaintPolicy[] = ["aggregate", "clean_only"];

const fail = (remedy: string): never => {
  throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy, culprit: "cell" });
};

export const externalViewKeyCore = (spec: ExternalViewSpec): string => `${spec.provider}.${spec.view}`;

const reqString = (rec: JcsObject, key: string, label: string): string => {
  const value = rec[key];
  return typeof value === "string" && value.length > 0 ? value : fail(`${label} ${key} must be a non-empty string`);
};

/** Strict closed-key decode of a staged `contracts/views/*.ts` descriptor. */
export function decodeExternalViewSpecCore(raw: unknown): ExternalViewSpec {
  if (!isJcsObject(raw)) return fail("external view descriptor must be an object");
  assertClosedKeys(raw, ["provider", "view", "doc", "taint_policy", "params", "row", "sim_mock"], "external view descriptor");
  const provider = assertEntityId(reqString(raw, "provider", "external view"), "external view provider");
  const view = assertEntityId(reqString(raw, "view", "external view"), "external view view");
  const label = `external view ${provider}.${view}`;
  const taintPolicy = typeof raw["taint_policy"] === "string" ? pickOneOf(TAINT_POLICIES, raw["taint_policy"]) : undefined;
  if (taintPolicy === undefined) return fail(`${label} taint_policy must be aggregate or clean_only`);
  const paramsRaw = raw["params"];
  const rowRaw = raw["row"];
  if (paramsRaw === undefined || paramsRaw === null) return fail(`${label} params missing`);
  if (rowRaw === undefined || rowRaw === null) return fail(`${label} row missing`);
  const simMockRaw = raw["sim_mock"];
  if (!isArrayOf(simMockRaw) || !simMockRaw.every(isJcsObject)) return fail(`${label} sim_mock must be an array of row objects`);
  return {
    provider,
    view,
    doc: reqString(raw, "doc", label),
    taint_policy: taintPolicy,
    params: decodeSchemaNodeCore(paramsRaw, `${label} params`, fail, 0, { strictClosedObjects: true }),
    row: decodeSchemaNodeCore(rowRaw, `${label} row`, fail, 0, { strictClosedObjects: true }),
    sim_mock: simMockRaw,
  };
}

const secretPaths = (node: SchemaNode, path: string): readonly string[] => {
  const self = node.meta.secret === true ? [path] : [];
  const unwrapped = unwrapSchema(node);
  if (unwrapped !== node) return [...self, ...secretPaths(unwrapped, path)];
  if (node.kind === "object")
    return [...self, ...objectEntries(node.properties).flatMap(([key, prop]) => secretPaths(prop, `${path}.${key}`))];
  if (node.kind === "array") return [...self, ...secretPaths(node.items, `${path}[]`)];
  return self;
};

const diag = (remedy: string): Diagnostic => createDiagnostic({ code: DiagCode.E_VERIFY_VIEW, remedy, culprit: "cell" });

/**
 * Semantic validation of a decoded spec: object params/row, zero `@secret`
 * fields anywhere in params/row, every `sim_mock` row matches the row
 * schema, and (when the manifest list is supplied) the provider is declared
 * in `system.manifest.view_providers[]`.
 */
export function validateExternalViewSpecCore(spec: ExternalViewSpec, viewProviders?: readonly string[] | undefined): readonly Diagnostic[] {
  const label = `external view ${externalViewKeyCore(spec)}`;
  const diags: Diagnostic[] = [];
  if (!TAINT_POLICIES.includes(spec.taint_policy)) diags.push(diag(`${label} taint_policy must be aggregate or clean_only`));
  if (spec.doc.length === 0) diags.push(diag(`${label} doc must be non-empty`));
  for (const [field, schema] of [
    ["params", spec.params],
    ["row", spec.row],
  ] as const) {
    if (unwrapSchema(schema).kind !== "object") diags.push(diag(`${label} ${field} must be an object schema`));
    for (const path of secretPaths(schema, field))
      diags.push(diag(`${label} ${path} is @secret; external views must not carry secret fields`));
  }
  for (const [index, row] of spec.sim_mock.entries()) {
    const errs = validateSchemaNode(spec.row, row);
    if (errs.length > 0) diags.push(diag(`${label} sim_mock[${index}] does not match row schema: ${errs.join("; ")}`));
  }
  if (viewProviders !== undefined && !viewProviders.includes(spec.provider))
    diags.push(diag(`${label} provider ${spec.provider} is not listed in system.manifest.view_providers[]`));
  return diags;
}
