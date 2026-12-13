import { type InstanceConfig, type RuntimeEnv, UnimplementedError } from "@capcli/contracts";

export function assertSafeDbPathCore(_dbPath: string): string {
  throw new UnimplementedError("store.open");
}

export function buildCoreSchemaDdlCore(): readonly string[] {
  throw new UnimplementedError("store.schemaDdl");
}

export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
  throw new UnimplementedError("store.assertBootPragma");
}

export function parseRuntimeInstanceConfigCore(_instanceConfigJson: string): InstanceConfig {
  throw new UnimplementedError("store.parseInstanceConfig");
}

export function assertEnvMatchCore(_actualEnv: RuntimeEnv, _requestedEnv: RuntimeEnv): void {
  throw new UnimplementedError("store.assertEnvMatch");
}

export function assertTxnBudgetCore(_elapsedMs: number, _ceilingMs: number): void {
  throw new UnimplementedError("store.assertTxnBudget");
}

export function assertDiskMarginCore(_freePct: number, _minFreePct: number): void {
  throw new UnimplementedError("store.assertDiskMargin");
}

export function buildCellIndexDdlCore(_cellId: string, _indexes: readonly (string | readonly string[])[]): readonly string[] {
  throw new UnimplementedError("store.buildCellIndexDdl");
}

export function parseCellTargetCore(_cellTarget: string): { readonly cellType: string; readonly partitionKey: string } {
  throw new UnimplementedError("store.parseCellTarget");
}
