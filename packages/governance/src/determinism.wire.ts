import { type WorkerRunOptions, cellWorkerPath, nowMs, runColdCellWorker, sha256Hex, upcastFixtureInput } from "@capcli/engine";
import {
  type CellFixtureTurn,
  type Diagnostic,
  type JcsValue,
  type SystemLimits,
  type VerifyStageResult,
  canonicalizeJcs,
  createCapcliError,
  extractPartitionKeyFromPayload,
  isPlainObject,
  resolveCellPartitionKey,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { assertFixtureExpectEffectsCore, toStageDiagnosticCore } from "./verify.core.js";
import type { ExtractedBundleArtifacts, StagedCellModuleEntry } from "./verify.types.js";

const fixturePartitionKey = (
  mod: StagedCellModuleEntry["module"],
  fix: CellFixtureTurn,
  upcasted: { readonly payload: JcsValue; readonly state: JcsValue },
): string => {
  const payloadKey = isPlainObject(upcasted.payload)
    ? extractPartitionKeyFromPayload(mod.manifest.concurrency, upcasted.payload)
    : undefined;
  const stateKey = isPlainObject(upcasted.state) ? extractPartitionKeyFromPayload(mod.manifest.concurrency, upcasted.state) : undefined;
  return (
    payloadKey ??
    stateKey ??
    (mod.manifest.concurrency.mode === "partitioned" ? fix.name : resolveCellPartitionKey(mod.manifest.concurrency, fix.payload))
  );
};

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
    const upcasted = await upcastFixtureInput(
      workerFile,
      ver,
      mod.manifest.schema_ver,
      fix.message,
      fix.state,
      fix.payload,
      limits.timeout_ms,
      workerOpts,
    );
    const prefetchBindings = { ...(mod.manifest.prefetch ?? {}), ...(mod.manifest.messages[fix.message]?.prefetch ?? {}) };
    const viewIds = Object.fromEntries(Object.entries(prefetchBindings).map(([slot, binding]) => [slot, binding.view_id]));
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
    const runA = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, [], workerOpts);
    const runB = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, [], workerOpts);
    if (canonicalizeJcs(runA) !== canonicalizeJcs(runB)) {
      return [createCapcliError("E_VERIFY_DETERMINISM", `non-deterministic fixture ${mod.manifest.id}.${fix.name}`, "cell").diagnostic];
    }
    return assertFixtureExpectEffectsCore(mod.manifest.id, fix, runA);
  } catch (err) {
    return [toStageDiagnosticCore(err instanceof Error ? err : String(err), "E_VERIFY_DETERMINISM")];
  }
}

export async function runDeterminismStage(
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  opts?: WorkerRunOptions,
): Promise<VerifyStageResult> {
  const start = nowMs();
  const diagnostics: Diagnostic[] = [];
  for (const cellEntry of Object.values(artifacts.cellModules)) {
    for (const fix of cellEntry.module.fixtures) {
      diagnostics.push(
        ...(await runFixtureDeterminism(stagingDir, cellEntry.module, fix, artifacts.systemManifest.limits, envWorkerOpts(opts))),
      );
    }
  }
  return { stage: "determinism", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics };
}
