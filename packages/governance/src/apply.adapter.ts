import type { EngineStoreHandle } from "@capcli/engine";
import { UnimplementedError } from "@capcli/protocol";
import type { PendingApplyRow } from "./apply.types";

export function nowMsGovAdapter(): number {
  return Date.now();
}

export function insertPendingApplyAdapter(_store: EngineStoreHandle, _row: PendingApplyRow, _maxPending: number): PendingApplyRow {
  throw new UnimplementedError("apply.insertPending");
}
