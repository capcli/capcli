import { type InstanceConfig, type RuntimeEnv, UnimplementedError, createCapcliError } from "@capcli/protocol";

export function assertSafeDbPathCore(_dbPath: string): string {
  throw new UnimplementedError("store.open");
}

export function buildCoreSchemaDdlCore(): readonly string[] {
  throw new UnimplementedError("store.schemaDdl");
}

export function buildJournalIndexDdlCore(): readonly string[] {
  return [
    "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
    "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
  ];
}

export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
  throw new UnimplementedError("store.assertBootPragma");
}

export function parseRuntimeInstanceConfigCore(_instanceConfigJson: string): InstanceConfig {
  throw new UnimplementedError("store.parseInstanceConfig");
}

export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: RuntimeEnv): RuntimeEnv {
  if (requestedEnv !== undefined && requestedEnv !== actualEnv) {
    throw createCapcliError("E_ENV_MISMATCH", `requested env ${requestedEnv} mismatches pinned instance env ${actualEnv}`, "caller");
  }
  return actualEnv;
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

export function deriveStateDirFromDbPathCore(_dbPath: string): string {
  throw new UnimplementedError("store.deriveStateDirFromDbPath");
}

export function buildJournalArchiveFilenameCore(_fromSeq: number, _toSeq: number): string {
  throw new UnimplementedError("store.buildJournalArchiveFilename");
}
