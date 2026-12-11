import { type RuntimeEnv, UnimplementedError } from "@capcli/protocol";
import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
import type { BundleRow, EngineStoreHandle, RuntimeMetaRow } from "./store.types";

export function validateStorePathCore(_dbPath: string): EngineStoreHandle {
  throw new UnimplementedError("store.open");
}

export function repairQuarantinedCellCore(_cellTarget: string, _dropPoison: boolean): CellRepairResult {
  throw new UnimplementedError("store.repairCell");
}

export function readRuntimeMetaCore(): RuntimeMetaRow {
  throw new UnimplementedError("store.readRuntimeMeta");
}

export function assertEnvMatchCore(_requestedEnv: RuntimeEnv): void {
  throw new UnimplementedError("store.assertEnvMatch");
}

export function readAppliedBundleCore(_bundleSha: string): BundleRow | null {
  throw new UnimplementedError("store.readAppliedBundle");
}

export function commitAppliedBundleCore(_bundle: AppliedBundleInput, _writeSeqDelta?: number): void {
  throw new UnimplementedError("store.commitAppliedBundle");
}
