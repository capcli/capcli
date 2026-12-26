import { DiagCode, FROZEN_LIMITS, type FullCutoverCommitInput, type HashFn, createCapcliError } from "@capcli/protocol";
import { nowMs, stderrLog } from "@capcli/runtime";
import { type CutoverCommitResult, type CutoverSwapFact, commitCutoverAtomic } from "./cutover-commit.wire.js";
import { readRuntimeMeta, reconcileCellIndexes } from "./store-meta.repo.js";
import type { EngineStore } from "./store.types.js";

/** Cutover orchestration: base pre-check, cell index reconcile, then the atomic repo txn. */
export function commitCutoverFullAtomic(
  store: EngineStore,
  input: FullCutoverCommitInput,
  sha256: HashFn,
  swap: CutoverSwapFact = { direction: "forward", schemaHash: "" },
): CutoverCommitResult {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expected_base_sha) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `cutover base ${activeSha ?? "none"} != ${input.expected_base_sha ?? "none"}`,
      culprit: "caller",
    });
  }
  for (const cellId of Object.keys(input.cell_indexes).sort()) {
    const specs = input.cell_indexes[cellId];
    if (specs !== undefined) reconcileCellIndexes(store, cellId, specs, sha256, input.max_indexes);
  }
  const start = nowMs();
  try {
    return commitCutoverAtomic(store, input, {
      direction: swap.direction,
      schemaHash: swap.schemaHash.length > 0 ? swap.schemaHash : sha256(input.bundle.registry_json),
    });
  } finally {
    const elapsed = nowMs() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLog("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}
