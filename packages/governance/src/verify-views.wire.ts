import { type EngineStore, withReadonlyViewDb } from "@capcli/engine";
import {
  DiagCode,
  type Diagnostic,
  type SchemaNode,
  type VerifyStageResult,
  createDiagnostic,
  fromEntries,
  objectEntries,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import { buildModuleIndexCore, checkEntityPrefixCore, deriveStampCore, isPrivateModuleEntityCore, scopeDiagCore } from "./modules.core.js";
import type { ProvenViewEntry } from "./sql-ast.types.js";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";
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
  const index = buildModuleIndexCore(artifacts.systemManifest.modules);
  const provenViews: Record<string, ProvenViewEntry> = {};
  const diagnostics: Diagnostic[] = [];
  for (const [viewId, viewSpec] of objectEntries(artifacts.views)) {
    try {
      const { entry, cell_type_refs } = proveViewEntryWithRefsCore(viewId, viewSpec.sql, stateSchemas);
      const owner = viewSpec.module_id;
      diagnostics.push(...checkEntityPrefixCore(index, "view", viewId, owner));
      for (const ref of cell_type_refs) {
        const target = artifacts.registryCells[ref];
        const stampedPrivate = target !== undefined && target.visibility === "private" && target.module !== owner;
        if (stampedPrivate || isPrivateModuleEntityCore(index, "cells", ref, owner))
          diagnostics.push(scopeDiagCore(`view ${viewId} references private module cell_type ${ref}`));
      }
      if (owner !== undefined && !entry.canonical_sql.includes(":scope_key"))
        diagnostics.push(
          createDiagnostic({
            code: DiagCode.E_VERIFY_SCOPE,
            remedy: `module view ${viewId} must bind :scope_key`,
            culprit: "cell",
          }),
        );
      const stamp = deriveStampCore(index, "views", viewId, owner);
      provenViews[viewId] = stamp === undefined ? entry : { ...entry, module: stamp.module, visibility: stamp.visibility };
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
