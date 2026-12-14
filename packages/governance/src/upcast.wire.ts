import {
  type CellStateUpgrade,
  type SignalPayloadUpgrade,
  readPendingUpcastCells,
  readPendingUpcastSignals,
  runColdUpcastWorker,
} from "@capcli/engine";
import type { EngineStoreHandle, RegistryJson } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { extractTargetCellAndMessageCore } from "./verify.core";

export async function collectPendingUpcasts(
  store: EngineStoreHandle,
  bundleDir: string,
  registry: RegistryJson,
  timeoutMs: number,
): Promise<{ readonly cellUpgrades: readonly CellStateUpgrade[]; readonly signalUpgrades: readonly SignalPayloadUpgrade[] }> {
  const cellUpgrades: CellStateUpgrade[] = [];
  for (const row of readPendingUpcastCells(store)) {
    const targetCell = registry.cells[row.cellType];
    if (targetCell === undefined || row.schemaVer >= targetCell.schema_ver) continue;
    const rawState = parseJcs(row.jsonState);
    if (rawState === null) continue;
    const res = await runColdUpcastWorker(
      bundleDir,
      { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: rawState },
      timeoutMs,
    );
    cellUpgrades.push({
      cellType: row.cellType,
      scopeKey: row.scopeKey,
      partitionKey: row.partitionKey,
      expectedEpoch: row.stateEpoch,
      toSchemaVer: targetCell.schema_ver,
      nextJsonState: canonicalizeJcs(res.value),
    });
  }
  const signalUpgrades: SignalPayloadUpgrade[] = [];
  for (const sig of readPendingUpcastSignals(store)) {
    const { cellId, msgName } = extractTargetCellAndMessageCore(sig.target);
    const targetCell = registry.cells[cellId];
    if (targetCell === undefined || sig.schemaVer >= targetCell.schema_ver) continue;
    const rawPayload = parseJcs(sig.payloadRef);
    if (rawPayload === null) continue;
    const res = await runColdUpcastWorker(
      bundleDir,
      { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: rawPayload },
      timeoutMs,
    );
    signalUpgrades.push({ signalId: sig.signalId, toSchemaVer: targetCell.schema_ver, nextPayloadRef: canonicalizeJcs(res.value) });
  }
  return { cellUpgrades, signalUpgrades };
}
