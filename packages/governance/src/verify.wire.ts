import type { EngineStoreHandle } from "@capcli/engine";
import type { RegistryViewEntry, SchemaNode } from "@capcli/protocol";
import { checkCellAstPurityCore } from "./ast-purity.core";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore, emitRegistryJsonCore } from "./contracts.core";
import { checkGoldenDiffCore, runVerifyPipelineCore } from "./diff.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import type { SourceArchive, VerifyOptions, VerifyReport } from "./verify.types";

export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
}

export function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): VerifyReport {
  checkCellAstPurityCore("", "", options.sliceCell);
  parseAndProveViewSqlCore("overview", "SELECT 1", {});
  const emptyRegistry = emitRegistryJsonCore("", {}, {}, []);
  checkRefReachabilityCore(emptyRegistry);
  detectNearDuplicateCellsCore(emptyRegistry);
  checkGoldenDiffCore(null, emptyRegistry);
  return runVerifyPipelineCore(store.dbPath, archive, options);
}
