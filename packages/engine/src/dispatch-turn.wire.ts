import { type DispatchCycleResult, type SchemaNode, type SystemLimits, parseSignalTarget } from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { finalizeTurnExecution, recordTurnFailure } from "./dispatch-commit.wire.js";
import { extractFaultInfoCore } from "./dispatch-exec.core.js";
import { prepareTurnExecution } from "./dispatch-exec.wire.js";
import { beginInFlightTurn, endInFlightTurn } from "./store-txn.core.js";
import type { EngineStore, SignalRow } from "./store.types.js";
import { cellWorkerPath, runColdCellWorker } from "./worker.wire.js";

/** One claimed signal through prepare -> cold worker -> finalize/failure. */
export async function executeSingleTurn(
  store: EngineStore,
  bundleDir: string,
  sig: SignalRow,
  turnStart: number,
  limits: SystemLimits,
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  let inputSchema: SchemaNode | null = null;
  let vaultLiterals: readonly string[] = [];
  const realStart = readNowMs();
  beginInFlightTurn(store);
  try {
    const prep = prepareTurnExecution({
      store,
      bundleDir,
      sig,
      turnStart,
      limits,
      markDebited: () => {
        budgetDebited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    inputSchema = prep.turnCtx.inputSchema;
    vaultLiterals = prep.vaultLiterals;
    const output = await runColdCellWorker({
      workerFile: cellWorkerPath(
        bundleDir,
        sig.target_cell !== null && sig.target_cell.length > 0
          ? sig.target_cell
          : (() => {
              const parsed = parseSignalTarget(sig.target);
              return parsed.kind === "cell" ? parsed.cellId : "";
            })(),
      ),
      input: prep.turnInput,
      timeoutMs: limits.timeout_ms,
      maxEgressBytes: prep.turnCtx.wireBytesCeiling,
      vaultLiterals: prep.vaultLiterals,
      opts: prep.workerOpts,
    });
    return finalizeTurnExecution({
      store,
      sig,
      turnCtx: prep.turnCtx,
      turnInput: prep.turnInput,
      prefetched: prep.prefetched,
      registry: prep.registry,
      output,
      vaultLiterals: prep.vaultLiterals,
      turnStart,
      durationMs: readNowMs() - realStart,
    });
  } catch (err) {
    return recordTurnFailure({
      store,
      sig,
      fault: extractFaultInfoCore(err instanceof Error ? err : null),
      turnStart,
      limits,
      budgetDebited,
      inputSchema,
      vaultLiterals,
      durationMs: readNowMs() - realStart,
    });
  } finally {
    endInFlightTurn(store);
  }
}
