import { DiagCode, FROZEN_LIMITS, type FullCutoverCommitInput, type HashFn, createCapcliError } from "@capcli/protocol";
import { nowMs, stderrLog } from "@capcli/runtime";
import { type CutoverCommitResult, type CutoverSwapFact, FORWARD_CUTOVER_SWAP, commitCutoverAtomic } from "./cutover-commit.wire.js";
import type { MirrorBinding } from "./driver.types.js";
import { readRuntimeMeta } from "./store-meta.wire.js";
import { buildCellIndexDdlCore } from "./store-schema.core.js";
import type { EngineStore } from "./store.types.js";

export async function commitCutoverFullAtomic(
  store: EngineStore,
  input: FullCutoverCommitInput,
  sha256: HashFn,
  swap: CutoverSwapFact = FORWARD_CUTOVER_SWAP,
  mirror?: MirrorBinding,
): Promise<CutoverCommitResult> {
  const activeSha = readRuntimeMeta(store).active_bundle_sha;
  if (activeSha !== input.expected_base_sha) {
    throw createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: `cutover base ${activeSha ?? "none"} != ${input.expected_base_sha ?? "none"}`,
      culprit: "caller",
    });
  }
  const ddlStatements: string[] = [];
  for (const cellId of Object.keys(input.cell_indexes).sort()) {
    const specs = input.cell_indexes[cellId];
    if (specs !== undefined) ddlStatements.push(...buildCellIndexDdlCore(cellId, specs, sha256, input.max_indexes));
  }
  const start = nowMs();
  try {
    return await commitCutoverAtomic(
      store,
      input,
      {
        direction: swap.direction,
        schemaHash: swap.schemaHash.length > 0 ? swap.schemaHash : sha256(input.bundle.registry_json),
      },
      mirror,
      ddlStatements,
    );
  } finally {
    const elapsed = nowMs() - start;
    if (elapsed > FROZEN_LIMITS.TXN_CEILING_MS) {
      stderrLog("txn_budget_exceeded", { op: "cutover", elapsed_ms: elapsed, ceiling_ms: FROZEN_LIMITS.TXN_CEILING_MS });
    }
  }
}
