import {
  DiagCode,
  type Diagnostic,
  EXTERNAL_VIEW_TAINT_POLICIES,
  type ExternalViewSpec,
  type SchemaNode,
  createDiagnostic,
  externalViewKeyCore,
  objectEntries,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";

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

export function validateExternalViewSpecCore(spec: ExternalViewSpec, viewProviders?: readonly string[] | undefined): readonly Diagnostic[] {
  const label = `external view ${externalViewKeyCore(spec)}`;
  const diags: Diagnostic[] = [];
  if (!EXTERNAL_VIEW_TAINT_POLICIES.includes(spec.taint_policy)) diags.push(diag(`${label} taint_policy must be aggregate or clean_only`));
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
