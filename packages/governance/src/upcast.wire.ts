import {
  type CellStateUpgrade,
  type SignalPayloadUpgrade,
  cellWorkerPath,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  runColdUpcastWorker,
} from "@capcli/engine";
import { type EngineStoreHandle, type RegistryJson, createCapcliError, parseSignalTarget } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";

export async function collectPendingUpcasts(
  store: EngineStoreHandle,
  bundleDir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
  const cellJobs = readPendingUpcastCells(store).flatMap((row) => {
    const targetCell = registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer === targetCell.schema_ver) return [];
    if (row.schemaVer > targetCell.schema_ver) {
      throw createCapcliError("E_SCHEMA_DRIFT", `cell ${row.cellType} schema_ver ${row.schemaVer} > ${targetCell.schema_ver}`, "caller");
    }
    return [
      runColdUpcastWorker(
        cellWorkerPath(bundleDir, row.cellType),
        { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
        timeoutMs,
      ).then(
        (res): CellStateUpgrade => ({
          cellType: row.cellType,
          scopeKey: row.scopeKey,
          partitionKey: row.partitionKey,
          expectedEpoch: row.stateEpoch,
          toSchemaVer: targetCell.schema_ver,
          nextJsonState: canonicalizeJcs(res.value),
        }),
      ),
    ];
  });
  const signalJobs = readPendingUpcastSignals(store).flatMap((sig) => {
    if (sig.payloadRef.startsWith("blob://")) return [];
    const { cellId, msgName } = parseSignalTarget(sig.target);
    const targetCell = registry.cells[cellId];
    if (targetCell === undefined || sig.schemaVer === targetCell.schema_ver) return [];
    if (sig.schemaVer > targetCell.schema_ver) {
      throw createCapcliError("E_SCHEMA_DRIFT", `signal ${sig.target} schema_ver ${sig.schemaVer} > ${targetCell.schema_ver}`, "caller");
    }
    return [
      runColdUpcastWorker(
        cellWorkerPath(bundleDir, cellId),
        { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
        timeoutMs,
      ).then(
        (res): SignalPayloadUpgrade => ({
          signalId: sig.signalId,
          toSchemaVer: targetCell.schema_ver,
          nextPayloadRef: canonicalizeJcs(res.value),
        }),
      ),
    ];
  });
  const [cellUpgrades, signalUpgrades] = await Promise.all([Promise.all(cellJobs), Promise.all(signalJobs)]);
  return { cellUpgrades, signalUpgrades };
}
