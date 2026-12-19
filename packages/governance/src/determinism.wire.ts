import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
import { type CellFixtureTurn, type Diagnostic, type SystemLimits, type VerifyStageResult, createCapcliError } from "@capcli/protocol";
import { canonicalizeEnvelope } from "@capcli/sdk";
import { nowMsGovAdapter } from "./verify.adapter";
import {
  assertFixtureExpectEffectsCore,
  buildFixturePrefetchedViewsCore,
  resolveFixturePartitionKeyCore,
  toStageDiagnosticCore,
} from "./verify.core";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types";

async function runFixtureDeterminism(
  stagingDir: string,
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  limits: SystemLimits,
): Promise<readonly Diagnostic[]> {
  const ver = fix.schemaVer ?? mod.manifest.schema_ver;
  try {
    const workerFile = cellWorkerPath(stagingDir, mod.manifest.id);
    const upcasted = await upcastFixtureInput(
      workerFile,
      ver,
      mod.manifest.schema_ver,
      fix.message,
      fix.state,
      fix.payload,
      limits.timeout_ms,
    );
    const input = {
      state: upcasted.state,
      message: fix.message,
      payload: upcasted.payload,
      prefetched_views: buildFixturePrefetchedViewsCore(fix.prefetched),
      ctx: {
        ts: fix.ts ?? 0,
        scope_key: "*",
        taint: fix.taint ?? "clean",
        corr_id: fix.name,
        epoch: 1,
        partition_key: resolveFixturePartitionKeyCore(mod.manifest, fix),
        permit_id: "verify",
        signal_id: fix.name,
      },
    } as const;
    const runA = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
    const runB = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
    if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
      return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
    }
    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
  } catch (err) {
    return [toStageDiagnosticCore(err, "E_VERIFY_DETERMINISM")];
  }
}

export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
  const start = nowMsGovAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits)));
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMsGovAdapter() - start, diagnostics };
}
