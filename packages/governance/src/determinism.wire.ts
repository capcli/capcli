import { type WorkerRunOptions, cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
import { DiagCode, fromEntries, objectEntries, objectValues } from "@capcli/protocol";
import {
  type CellFixtureTurn,
  type Diagnostic,
  type JcsValue,
  type SystemLimits,
  type VerifyStageResult,
  canonicalizeJcs,
  createCapcliError,
  resolveTargetPartition,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { nowMs, sha256Hex } from "@capcli/runtime";
import { assertFixtureExpectEffectsCore } from "./fixture-assert.core.js";
import { toStageDiagnosticCore } from "./verify-report.core.js";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types.js";

const fixturePartitionKey = (
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  upcasted: { readonly payload: JcsValue; readonly state: JcsValue },
): string =>
  resolveTargetPartition({
    policy: "fixture",
    targetCell: mod.manifest.id,
    concurrency: mod.manifest.concurrency,
    payload: upcasted.payload,
    state: upcasted.state,
    strictPayload: fix.payload,
    fallbackName: fix.name,
  }).partitionKey ?? fix.name;

const envWorkerOpts = (opts?: WorkerRunOptions): WorkerRunOptions => opts ?? {};

async function runFixtureDeterminism(
  stagingDir: string,
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  limits: SystemLimits,
  workerOpts: WorkerRunOptions,
): Promise<readonly Diagnostic[]> {
  const ver = fix.schemaVer ?? mod.manifest.schema_ver;
  try {
    const workerFile = cellWorkerPath(stagingDir, mod.manifest.id);
    const upcasted = await upcastFixtureInput({
      workerFile,
      fromVer: ver,
      toVer: mod.manifest.schema_ver,
      message: fix.message,
      state: fix.state,
      payload: fix.payload,
      timeoutMs: limits.timeout_ms,
      opts: workerOpts,
    });
    const prefetchBindings = { ...(mod.manifest.prefetch ?? {}), ...(mod.manifest.messages[fix.message]?.prefetch ?? {}) };
    const viewIds = fromEntries(objectEntries(prefetchBindings).map(([slot, binding]) => [slot, binding.view_id]));
    const input = {
      state: upcasted.state,
      message: fix.message,
      payload: upcasted.payload,
      prefetched_views: toPrefetchedViewsMap(fix.prefetched, sha256Hex, viewIds),
      ctx: {
        ts: fix.ts ?? 0,
        scope_key: "*",
        taint: fix.taint ?? "clean",
        corr_id: fix.name,
        epoch: 1,
        partition_key: fixturePartitionKey(mod, fix, upcasted),
        permit_id: "verify",
        signal_id: fix.name,
      },
    };
    const runA = await runColdCellWorker({
      workerFile,
      input,
      timeoutMs: limits.timeout_ms,
      maxEgressBytes: limits.max_call_egress_bytes,
      vaultLiterals: [],
      opts: workerOpts,
    });
    const runB = await runColdCellWorker({
      workerFile,
      input,
      timeoutMs: limits.timeout_ms,
      maxEgressBytes: limits.max_call_egress_bytes,
      vaultLiterals: [],
      opts: workerOpts,
    });
    if (canonicalizeJcs(runA) !== canonicalizeJcs(runB)) {
      return [
        createCapcliError({
          code: DiagCode.E_VERIFY_DETERMINISM,
          remedy: `non-deterministic fixture ${mod.manifest.id}.${fix.name}`,
          culprit: "cell",
        }).diagnostic,
      ];
    }
    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
  } catch (err) {
    return [toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_DETERMINISM)];
  }
}

export async function runDeterminismStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  opts?: WorkerRunOptions,
): Promise<VerifyStageResult> {
  const start = nowMs();
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of objectValues(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(
        ...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits, envWorkerOpts(opts))),
      );
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics };
}
