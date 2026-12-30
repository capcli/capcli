import {
  DiagCode,
  type Diagnostic,
  EXTERNAL_VIEW_TAINT_POLICIES,
  type ExternalViewSpec,
  createDiagnostic,
  registeredViewKeyCore,
  secretPathsCore,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";

export function validateExternalViewSpecCore(spec: ExternalViewSpec, viewProviders?: readonly string[] | undefined): readonly Diagnostic[] {
  const label = `external view ${registeredViewKeyCore(spec.provider, spec.view)}`;
  const diags: Diagnostic[] = [];
  if (!EXTERNAL_VIEW_TAINT_POLICIES.includes(spec.taint_policy))
    diags.push(
      createDiagnostic({ code: DiagCode.E_VERIFY_VIEW, remedy: `${label} taint_policy must be aggregate or clean_only`, culprit: "cell" }),
    );
  if (spec.doc.length === 0)
    diags.push(createDiagnostic({ code: DiagCode.E_VERIFY_VIEW, remedy: `${label} doc must be non-empty`, culprit: "cell" }));
  for (const [field, schema] of [
    ["params", spec.params],
    ["row", spec.row],
  ] as const) {
    if (unwrapSchema(schema).kind !== "object")
      diags.push(createDiagnostic({ code: DiagCode.E_VERIFY_VIEW, remedy: `${label} ${field} must be an object schema`, culprit: "cell" }));
    for (const path of secretPathsCore(schema, field))
      diags.push(
        createDiagnostic({
          code: DiagCode.E_VERIFY_VIEW,
          remedy: `${label} ${path} is @secret; external views must not carry secret fields`,
          culprit: "cell",
        }),
      );
  }
  for (const [index, row] of spec.sim_mock.entries()) {
    const errs = validateSchemaNode(spec.row, row);
    if (errs.length > 0)
      diags.push(
        createDiagnostic({
          code: DiagCode.E_VERIFY_VIEW,
          remedy: `${label} sim_mock[${index}] does not match row schema: ${errs.join("; ")}`,
          culprit: "cell",
        }),
      );
  }
  if (viewProviders !== undefined && !viewProviders.includes(spec.provider))
    diags.push(
      createDiagnostic({
        code: DiagCode.E_VERIFY_VIEW,
        remedy: `${label} provider ${spec.provider} is not listed in system.manifest.view_providers[]`,
        culprit: "cell",
      }),
    );
  return diags;
}
