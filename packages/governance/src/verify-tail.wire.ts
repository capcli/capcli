import { countLiveCellsByType, parseRegistryJsonCore, readActiveBundle, readInstanceConfig } from "@capcli/engine";
import { validateResourceSimMocks } from "@capcli/io-server";
import {
  DiagCode,
  type RegistryJson,
  type StagedBundleArtifact,
  type VerifyStageResult,
  createCapcliError,
  objectValues,
  validateResourceSpec,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { commitStagedBundleCutover } from "./cutover.wire.js";
import { checkGoldenDiffCore } from "./diff.core.js";
import type { GovernanceStore } from "./engine-store.wire.js";
import { validateExternalViewSpecCore } from "./external-view.core.js";
import { checkSafeRetireCore } from "./safe-retire.core.js";
import { readSafeRetireMetrics } from "./safe-retire.wire.js";
import { buildScenarioStorePath, runBundleScenarios } from "./scenario-store.wire.js";
import { collectPendingUpcasts } from "./upcast.wire.js";
import { toStageDiagnosticCore } from "./verify-report.core.js";
import type { ExtractedBundleArtifacts } from "./verify.types.js";

export function runResourcesStage(store: GovernanceStore, artifacts: ExtractedBundleArtifacts, startMs: number): VerifyStageResult {
  try {
    const config = readInstanceConfig(store);
    for (const spec of objectValues(artifacts.externalViews)) {
      const diags = validateExternalViewSpecCore(spec, artifacts.systemManifest.view_providers ?? []);
      const first = diags[0];
      if (first !== undefined) throw createCapcliError({ code: DiagCode.E_VERIFY_VIEW, remedy: first.remedy, culprit: "cell" });
    }
    for (const res of objectValues(artifacts.resources)) {
      validateResourceSpec(res);
      validateResourceSimMocks(res);
      const ref = res.http.base_url_ref.replace(/^endpoint:\/\//, "");
      if (config.sim.mode !== "mock" && config.sim.mode !== "dry-run" && config.endpoints[ref] === undefined) {
        throw createCapcliError({
          code: DiagCode.E_MISSING_SECRET,
          remedy: `missing endpoint binding ${res.http.base_url_ref} for resource ${res.id}; add endpoints.${ref} to instance.json`,
          culprit: "caller",
        });
      }
    }
    return { stage: "resources", ok: true, duration_ms: nowMs() - startMs, diagnostics: [] };
  } catch (err) {
    return {
      stage: "resources",
      ok: false,
      duration_ms: nowMs() - startMs,
      diagnostics: [toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_RESOURCE)],
    };
  }
}

interface SnapshotTailInput {
  readonly store: GovernanceStore;
  readonly snapStore: GovernanceStore;
  readonly stagingDir: string;
  readonly snapPath: string;
  readonly bundleDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly sliceCell?: string | undefined;
}

export async function runSnapshotAndTailStages(input: SnapshotTailInput, startMs: number): Promise<readonly VerifyStageResult[]> {
  const { store, snapStore, stagingDir, snapPath, bundleDir, staged, artifacts, sliceCell } = input;
  const snapStart = startMs;
  const { bundle: prevBundle } = readActiveBundle(store);
  const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJsonCore(prevBundle.registry_json) : null;
  const snapDiags =
    sliceCell !== undefined
      ? []
      : [
          ...checkSafeRetireCore(
            prevRegistry,
            staged.registry,
            readSafeRetireMetrics(snapStore),
            countLiveCellsByType(snapStore, Object.keys(staged.registry.cells)),
          ),
        ];
  try {
    const { cell_upgrades, signal_upgrades } = await collectPendingUpcasts(
      snapStore,
      bundleDir,
      staged.registry,
      artifacts.systemManifest.limits.timeout_ms,
    );
    await commitStagedBundleCutover({
      store: snapStore,
      staged,
      expectedBaseSha: prevRegistry?.bundle_sha256 ?? null,
      cellUpgrades: cell_upgrades,
      signalUpgrades: signal_upgrades,
      nowMs: snapStart,
    });
  } catch (err) {
    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_AST));
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMs() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMs();
  const scenPath = sliceCell === undefined ? await buildScenarioStorePath(stagingDir, snapStore, staged, snapStart) : snapPath;
  const scenRunDiags = sliceCell !== undefined ? [] : await runBundleScenarios(stagingDir, bundleDir, scenPath, artifacts, snapStart);
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenRunDiags.length === 0,
    duration_ms: nowMs() - scenStart,
    diagnostics: scenRunDiags,
  };
  const goldStart = nowMs();
  const goldDiags = sliceCell !== undefined ? [] : checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = {
    stage: "surface_golden",
    ok: true,
    requires_approval: goldDiags.length > 0,
    duration_ms: nowMs() - goldStart,
    diagnostics: goldDiags,
  };
  return [snapStage, scenStage, goldStage];
}
