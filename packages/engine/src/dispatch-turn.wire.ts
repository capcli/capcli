import { type DispatchCycleResult, type SchemaNode, type SystemLimits, parseSignalTarget } from "@capcli/protocol";
import { nowMs as readNowMs } from "@capcli/runtime";
import { finalizeTurnExecution, recordTurnFailure } from "./dispatch-commit.wire.js";
import { extractFaultInfoCore } from "./dispatch-exec.core.js";
import { prepareTurnExecution } from "./dispatch-exec.wire.js";
import type { EngineHandleOptions } from "./driver.types.js";
import { assertVaultScanAvailable, loadExecutionContext } from "./execution-context.wire.js";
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
  options: EngineHandleOptions = {},
): Promise<DispatchCycleResult> {
  let budgetDebited = false;
  let inputSchema: SchemaNode | null = null;
  const realStart = readNowMs();
  beginInFlightTurn(store);
  try {
    const prep = await prepareTurnExecution({
      store,
      bundleDir,
      sig,
      turnStart,
      limits,
      options,
      markDebited: () => {
        budgetDebited = true;
      },
    });
    if (prep.kind === "staged") return prep.result;
    inputSchema = prep.turnCtx.inputSchema;
    // Fail-closed gate: required vault scanning with no io-server callback
    // refuses the turn before any worker sees unscanned input.
    const exec = loadExecutionContext(store, options);
    assertVaultScanAvailable(exec);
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
      vaultScan: options.vaultScan,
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
      options,
      durationMs: readNowMs() - realStart,
    });
  } finally {
    endInFlightTurn(store);
  }
}
