import { type EngineStoreHandle, createBackupSnapshot, readAppliedBundle, readRuntimeMeta } from "@capcli/engine";
import { type RegistryJson, type RegistryViewEntry, type SchemaNode, UnimplementedError } from "@capcli/protocol";
import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
import { checkGoldenDiffCore } from "./diff.core";
import { parseOpenApiJsonCore } from "./openapi.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources } from "./ts-host.wire";
import type { SourceArchive, VerifyOptions, VerifyReport } from "./verify.types";

export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
}

export function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  const stagingDir = stageArchiveToDir(archive, "");
  typecheckBundleSources(stagingDir, options.tsLibDir ?? "");
  const staged = buildBundleMetadata({}, {}, []);
  parseOpenApiJsonCore("{}", [], staged.bundle_sha256);
  checkRefReachabilityCore(staged.registry);
  detectNearDuplicateCellsCore(staged.registry);
  const meta = readRuntimeMeta(store);
  const prevBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const prevRegistry: RegistryJson | null = prevBundle !== null ? staged.registry : null;
  checkGoldenDiffCore(prevRegistry, staged.registry);
  createBackupSnapshot(store, stagingDir);
  return Promise.reject(new UnimplementedError("governance.runVerify"));
}
