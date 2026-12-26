import { engineRegistryViewOf, withEngineDb } from "@capcli/engine";
import { DiagCode, type Diagnostic, type SchemaNode, type VerifyStageResult, fromEntries, objectEntries } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import type { GovernanceStore } from "./engine-store.wire.js";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { parseAndProveViewSqlCore } from "./sql-proof.core.js";
import { toStageDiagnosticCore } from "./verify-report.core.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";
import { assertViewTenantIsolationCore, buildViewTestParamsCore } from "./view-isolation.core.js";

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
      provenViews[viewId] = parseAndProveViewSqlCore(viewId, viewSpec.sql, stateSchemas);
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
    }
  }
  return {
    provenViews,
    stage: { stage: "view_proof", ok: diagnostics.length === 0, duration_ms: nowMs() - startMs, diagnostics },
  };
}

export function runViewsIsolationStage(
  snapStore: GovernanceStore,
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
      const def = buildViewDefinition(viewId, entry.canonical_sql, engineRegistryViewOf(entry));
      const params = buildViewTestParamsCore(entry);
      const scopeKey = entry.root_only ? "*" : null;
      const resA = withEngineDb(snapStore, "ro", (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_a", params }));
      const resB = withEngineDb(snapStore, "ro", (db) => executeViewQuery(db, def, { scope_key: scopeKey ?? "tenant_b", params }));
      diagnostics.push(...assertViewTenantIsolationCore(viewId, resA.items, resB.items));
    } catch (err) {
      diagnostics.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_VIEW));
    }
  }
  return {
    stage: "view_isolation",
    ok: diagnostics.length === 0,
    duration_ms: viewProofStage.duration_ms + (nowMs() - startMs),
    diagnostics,
  };
}
