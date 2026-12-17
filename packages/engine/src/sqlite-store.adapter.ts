import {
  type BlobRefInput,
  type BundleRow,
  type CellRepairResult,
  type EngineStoreHandle,
  type PermitGrantResult,
  type PermitSummary,
  type RuntimeMetaRow,
  UnimplementedError,
} from "@capcli/protocol";
import type {
  BootPragmaSnapshot,
  CutoverCommitInput,
  PendingCellUpcastRow,
  PendingSignalUpcastRow,
  ScopedBlobRecord,
} from "./driver.types";
import type { CellRow, PermitRow } from "./store.types";

export function openSqliteDbAdapter(_dbPath: string): EngineStoreHandle {
  throw new UnimplementedError("sqlite.openDb");
}

export function readBootPragmasAdapter(_store: EngineStoreHandle): BootPragmaSnapshot {
  throw new UnimplementedError("sqlite.readBootPragmas");
}

export function execSqliteDdlAdapter(_store: EngineStoreHandle, _statements: readonly string[]): void {
  throw new UnimplementedError("sqlite.execDdl");
}

export function readRuntimeMetaAdapter(_store: EngineStoreHandle): RuntimeMetaRow {
  throw new UnimplementedError("sqlite.readRuntimeMeta");
}

export function seedRuntimeMetaAdapter(_store: EngineStoreHandle, _instanceId: string, _instanceConfigJson: string): void {
  throw new UnimplementedError("sqlite.seedRuntimeMeta");
}

export function readAppliedBundleAdapter(_store: EngineStoreHandle, _bundleSha: string): BundleRow | null {
  throw new UnimplementedError("sqlite.readAppliedBundle");
}

export function readPendingUpcastCellsAdapter(_store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
  throw new UnimplementedError("sqlite.readPendingUpcastCells");
}

export function readPendingUpcastSignalsAdapter(_store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
  throw new UnimplementedError("sqlite.readPendingUpcastSignals");
}

export function commitCutoverAtomicAdapter(_store: EngineStoreHandle, _input: CutoverCommitInput): void {
  throw new UnimplementedError("sqlite.commitCutoverAtomic");
}

export function repairQuarantinedCellAdapter(
  _store: EngineStoreHandle,
  _scopeKey: string,
  _cellType: string,
  _partitionKey: string,
  _dropPoison: boolean,
): CellRepairResult {
  throw new UnimplementedError("sqlite.repairCell");
}

export function putBlobAdapter(
  _store: EngineStoreHandle,
  _scopeKey: string,
  _bytes: Uint8Array,
  _mime: string,
  _strictIsolation: boolean,
  _ref?: BlobRefInput,
): string {
  throw new UnimplementedError("sqlite.putBlob");
}

export function getBlobAdapter(_store: EngineStoreHandle, _sha256: string): ScopedBlobRecord | null {
  throw new UnimplementedError("sqlite.getBlob");
}

export function attachBlobRefAdapter(_store: EngineStoreHandle, _sha256: string, _ref: BlobRefInput): void {
  throw new UnimplementedError("sqlite.attachBlobRef");
}

export function detachBlobRefsAdapter(_store: EngineStoreHandle, _scopeKey: string, _refKind: string, _refId: string): number {
  throw new UnimplementedError("sqlite.detachBlobRefs");
}

export function readPermitByHashAdapter(_store: EngineStoreHandle, _tokenHash: string): PermitRow | null {
  throw new UnimplementedError("sqlite.readPermitByHash");
}

export function insertPermitAdapter(_store: EngineStoreHandle, _row: PermitRow, _result: PermitGrantResult): PermitGrantResult {
  throw new UnimplementedError("sqlite.insertPermit");
}

export function revokePermitAdapter(_store: EngineStoreHandle, _permitId: string): boolean {
  throw new UnimplementedError("sqlite.revokePermit");
}

export function listPermitsAdapter(_store: EngineStoreHandle, _scopeKey?: string): readonly PermitSummary[] {
  throw new UnimplementedError("sqlite.listPermits");
}

export function inspectPermitAdapter(_store: EngineStoreHandle, _permitId: string): PermitSummary | null {
  throw new UnimplementedError("sqlite.inspectPermit");
}

export function checkpointSqliteTruncateAdapter(_dbPath: string): void {
  throw new UnimplementedError("sqlite.checkpointTruncate");
}

export function readDbInstanceIdAdapter(_dbPath: string): string {
  throw new UnimplementedError("sqlite.readDbInstanceId");
}

export function readWebhookPermitAdapter(_store: EngineStoreHandle, _resourceId: string): PermitRow | null {
  throw new UnimplementedError("sqlite.readWebhookPermit");
}

export function readActiveCellsAdapter(_store: EngineStoreHandle, _scopeKey: string): readonly CellRow[] {
  throw new UnimplementedError("sqlite.readActiveCells");
}
