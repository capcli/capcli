import { type EngineStore, withReadonlyViewDb } from "@capcli/engine";
import { DiagCode, type Diagnostic, type SchemaNode, type VerifyStageResult, fromEntries, objectEntries } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { proveViewEntryCore } from "./sql-proof.core.js";
import { toStageDiagnosticCore } from "./verify-report.core.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";
import { assertViewTenantIsolationCore, buildViewTestParamsCore } from "./view-isolation.core.js";

const viewStageResult = (stage: VerifyStageResult["stage"], durationMs: number, diagnostics: readonly Diagnostic[]): VerifyStageResult => ({
  stage,
  ok: diagnostics.length === 0,
  duration_ms: durationMs,
  diagnostics,
});

const pushViewDiagnostic = (diagnostics: Diagnostic[], err: unknown): void => {
  diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
};

function buildStateSchemas(artifacts: ExtractedBundleArtifacts): Record<string, SchemaNode> {
  return fromEntries(
    objectEntries(artifacts.registryCells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
}

export function proveWorkspaceViews(
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): {
  readonly provenViews: Readonly<Record<string, ProvenViewEntry>>;
  readonly stage: VerifyStageResult;
} {
  const stateSchemas = buildStateSchemas(artifacts);
  const provenViews: Record<string, ProvenViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of objectEntries(artifacts.views)) {
    try {
      provenViews[viewId] = proveViewEntryCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      pushViewDiagnostic(diagnostics, err);
    }
  }
  return { provenViews, stage: viewStageResult("view_proof", nowMs() - startMs, diagnostics) };
}

export function runViewsIsolationStage(
  snapStore: EngineStore,
  provenViews: Readonly<Record<string, ProvenViewEntry>>,
  viewProofStage: VerifyStageResult,
  artifacts: ExtractedBundleArtifacts,
  startMs: number,
): VerifyStageResult {
  const diagnostics = [...viewProofStage.diagnostics];
  for (const [viewId, entry] of objectEntries(provenViews)) {
    const viewSpec = artifacts.views[viewId];
    if (viewSpec === undefined) continue;
    try {
      const def = buildViewDefinition(viewId, entry.canonical_sql, entry);
      const params = buildViewTestParamsCore(entry);
      const scopeKey = entry.root_only ? "*" : null;
      const resA = withReadonlyViewDb(snapStore, (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_a", params }));
      const resB = withReadonlyViewDb(snapStore, (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_b", params }));
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      pushViewDiagnostic(diagnostics, err);
    }
  }
  return viewStageResult("view_isolation", viewProofStage.duration_ms + (nowMs() - startMs), diagnostics);
}
