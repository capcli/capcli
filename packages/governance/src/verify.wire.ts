import { type EngineStoreHandle, createBackupSnapshot, readAppliedBundle, readRuntimeMeta, runColdCellWorker } from "@capcli/engine";
import type { RegistryJson, RegistryViewEntry, SchemaNode } from "@capcli/protocol";
import { buildBundleMetadata, stageArchiveToDir } from "./bundle.wire";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./contracts.core";
import { assembleVerifyReportCore, checkGoldenDiffCore } from "./diff.core";
import { parseOpenApiJsonCore } from "./openapi.core";
import { parseAndProveViewSqlCore } from "./sql-proof.core";
import { typecheckBundleSources } from "./ts-host.wire";
import type { SourceArchive, VerifyOptions, VerifyReport } from "./verify.types";

export function verifyViewSql(viewId: string, sqlText: string, stateSchemas: Readonly<Record<string, SchemaNode>>): RegistryViewEntry {
  return parseAndProveViewSqlCore(viewId, sqlText, stateSchemas);
}

export async function verifySystemArchive(store: EngineStoreHandle, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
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
  await runColdCellWorker(
    stagingDir,
    {
      state: null,
      message: "",
      payload: {},
      prefetched_views: {},
      ctx: {
        ts: 0,
        scope_key: "*",
        taint: "clean",
        corr_id: "verify",
        epoch: 0,
        partition_key: "_",
        permit_id: "verify",
        signal_id: "verify",
      },
    },
    10_000,
    5_242_880,
  );
  return assembleVerifyReportCore(staged);
}
