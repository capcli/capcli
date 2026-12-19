import { cellWorkerPath, nowMsAdapter, runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
import {
  type CellFixtureTurn,
  type Diagnostic,
  type SystemLimits,
  type VerifyStageResult,
  createCapcliError,
  resolveCellPartitionKey,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
import { assertFixtureExpectEffectsCore, toStageDiagnosticCore } from "./verify.core";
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
      prefetched_views: toPrefetchedViewsMap(fix.prefetched),
      ctx: {
        ts: fix.ts ?? 0,
        scope_key: "*",
        taint: fix.taint ?? "clean",
        corr_id: fix.name,
        epoch: 1,
        partition_key: resolveCellPartitionKey(mod.manifest.concurrency, fix.payload),
        permit_id: "verify",
        signal_id: fix.name,
      },
    } as const;
    const runA = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
    const runB = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
    if (canonicalizeJcs(assertStrictJcs(runA)) !== canonicalizeJcs(assertStrictJcs(runB))) {
      return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
    }
    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
  } catch (err) {
    return [toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_DETERMINISM")];
  }
}

export async function runDeterminismStage(stagingDir: string, artifacts: ExtractedBundleArtifacts): Promise<VerifyStageResult> {
  const start = nowMsAdapter();
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits)));
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMsAdapter() - start, diagnostics };
}
