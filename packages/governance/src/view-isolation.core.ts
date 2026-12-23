import { DiagCode, type Diagnostic, type JcsObject, type RegistryViewEntry, createDiagnostic, fromEntries, hasOwn } from "@capcli/protocol";

export const buildViewTestParamsCore = (entry: RegistryViewEntry): JcsObject => fromEntries(entry.optional_params.map((p) => [p, null]));
const scopeKeyOf = (row: JcsObject): string | null => {
  if (!hasOwn(row, "scope_key")) return null;
  const v = row["scope_key"];
  return typeof v === "string" ? v : null;
};
export function assertViewTenantIsolationCore(
  viewId: string,
  tenantARows: readonly JcsObject[],
  tenantBRows: readonly JcsObject[],
): readonly Diagnostic[] {
  if (tenantARows.length === 0 && tenantBRows.length === 0) {
    return [];
  }
  const leakOf = (rows: readonly JcsObject[], expected: "tenant_a" | "tenant_b"): number =>
    rows.filter((r) => {
      const scope = scopeKeyOf(r);
      return scope !== expected;
    }).length;
  const unscoped = tenantARows.filter((r) => scopeKeyOf(r) === null).length + tenantBRows.filter((r) => scopeKeyOf(r) === null).length;
  const aLeak = leakOf(tenantARows, "tenant_a");
  const bLeak = leakOf(tenantBRows, "tenant_b");
  const total = aLeak + bLeak;
  return [
    ...(unscoped > 0
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `view ${viewId} does not expose a usable scope_key column for ${unscoped} rows; tenant isolation unprovable`,
            culprit: "cell",
            measured: unscoped,
            ceiling: 0,
          }),
        ]
      : []),
    ...(total > 0
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_VIEW,
            remedy: `view ${viewId} leaked ${total} rows across tenant scopes`,
            culprit: "cell",
            measured: total,
            ceiling: 0,
          }),
        ]
      : []),
  ];
}
