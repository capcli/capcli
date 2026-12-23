import {
  type WorkerRunOptions,
  cellWorkerPath,
  readInstanceConfig,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  runColdUpcastWorker,
} from "@capcli/engine";
import {
  type CellStateUpgrade,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  type SignalPayloadUpgrade,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<readonly R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = next;
      if (idx >= items.length) return;
      next += 1;
      const item = items[idx];
      if (item !== undefined) out[idx] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

const storeWorkerOpts = (store: EngineStoreHandle): WorkerRunOptions => {
  try {
    const config = readInstanceConfig(store);
    return { sandbox: config.worker?.sandbox, env: config.env };
  } catch {
    return {};
  }
};

export async function collectPendingUpcasts(
  store: EngineStoreHandle,
  bundleDir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
  const workerOpts = storeWorkerOpts(store);
  const cellRows = readPendingUpcastCells(store).flatMap((row) => {
    const targetCell = registry.cells[row.cellType];
    if (targetCell === undefined || row.schema_ver === targetCell.schema_ver) return [];
    if (row.schema_ver > targetCell.schema_ver) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `cell ${row.cellType} schema_ver ${row.schema_ver} > ${targetCell.schema_ver}`,
        culprit: "caller",
      });
    }
    return [{ row, toVer: targetCell.schema_ver }];
  });
  const signalRows = readPendingUpcastSignals(store).flatMap((sig) => {
    if (sig.payloadRef.startsWith("blob://"))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `signal ${sig.signalId} payload ${sig.payloadRef} requires upcast; blob:// payloads cannot be upcast inline`,
        culprit: "caller",
      });
    const parsed = parseSignalTarget(sig.target);
    if (parsed.kind !== "cell") return [];
    const targetCell = registry.cells[parsed.cellId];
    if (targetCell === undefined || sig.schema_ver === targetCell.schema_ver) return [];
    if (sig.schema_ver > targetCell.schema_ver) {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `signal ${sig.target} schema_ver ${sig.schema_ver} > ${targetCell.schema_ver}`,
        culprit: "caller",
      });
    }
    return [{ sig, cellId: parsed.cellId, msgName: parsed.msgName, toVer: targetCell.schema_ver }];
  });
  const cellUpgrades = await mapBounded(cellRows, FROZEN_LIMITS.DEFAULT_WORKERS, async ({ row, toVer }): Promise<CellStateUpgrade> => {
    const res = await runColdUpcastWorker(
      cellWorkerPath(bundleDir, row.cellType),
      { kind: "state", from_ver: row.schema_ver, to_ver: toVer, value: parseJcs(row.jsonState) },
      timeoutMs,
      workerOpts,
    );
    return {
      cellType: row.cellType,
      scopeKey: row.scopeKey,
      partitionKey: row.partitionKey,
      expectedEpoch: row.stateEpoch,
      toSchemaVer: toVer,
      nextJsonState: canonicalizeJcs(res.value),
    };
  });
  const signalUpgrades = await mapBounded(
    signalRows,
    FROZEN_LIMITS.DEFAULT_WORKERS,
    async ({ sig, cellId, msgName, toVer }): Promise<SignalPayloadUpgrade> => {
      const res = await runColdUpcastWorker(
        cellWorkerPath(bundleDir, cellId),
        { kind: "signal", from_ver: sig.schema_ver, to_ver: toVer, message: msgName, value: parseJcs(sig.payloadRef) },
        timeoutMs,
        workerOpts,
      );
      return { signalId: sig.signalId, toSchemaVer: toVer, nextPayloadRef: canonicalizeJcs(res.value) };
    },
  );
  return { cellUpgrades, signalUpgrades };
}
