import { buildViewDefinition, executeViewQuery } from "@capcli/engine";
import {
  DiagCode,
  type Diagnostic,
  type EngineStoreHandle,
  type RegistryViewEntry,
  type SchemaNode,
  type VerifyStageResult,
  fromEntries,
  objectEntries,
  ownPropValue,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { parseAndProveViewSqlCore } from "./sql-proof.core.js";
import { toStageDiagnosticCore } from "./verify-report.core.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";
import { assertViewTenantIsolationCore, buildViewTestParamsCore } from "./view-isolation.core.js";

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  return fromEntries(
    objectEntries(artifacts.registryCells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
}

export function proveWorkspaceViews(artifacts: ExtractedBundleArtifacts): {
  readonly provenViews: Readonly<Record<string, RegistryViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const start = nowMs();
  const stateSchemas = buildStateSchemas(artifacts);
  const provenViews: Record<string, RegistryViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of objectEntries(artifacts.views)) {
    try {
      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
    }
  }
  return {
    provenViews,
    stage: { stage: "view_proof", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics },
  };
}

export function runViewsIsolationStage(
  snapStore: EngineStoreHandle,
  provenViews: Readonly<Record<string, RegistryViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
): VerifyStageResult {
  const start = nowMs();
  const diagnostics = [...viewProofStage.diagnostics];
  for (const [viewId, entry] of objectEntries(provenViews)) {
    const viewSpec = artifacts.views[viewId];
    if (viewSpec === undefined) continue;
    try {
      const canonicalSql = ownPropValue(entry, "canonical_sql");
      const def = buildViewDefinition(viewId, typeof canonicalSql === "string" ? canonicalSql : viewSpec.sql, entry);
      const params = buildViewTestParamsCore(entry);
      const rootOnly = ownPropValue(entry, "root_only") === true;
      const resA = executeViewQuery(snapStore, def, { scope_key: rootOnly ? "*" : "tenant_a", params });
      const resB = executeViewQuery(snapStore, def, { scope_key: rootOnly ? "*" : "tenant_b", params });
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
    }
  }
  return {
    stage: "view_isolation",
    ok: diagnostics.length === 0,
    duration_ms: viewProofStage.duration_ms + (nowMs() - start),
    diagnostics,
  };
}
