import {
  type EngineStore,
  assertInstanceConfigNoDrift,
  assertMirrorNotFenced,
  countLiveCellsByType,
  createBackupSnapshot,
  decodeResourceSpecCore,
  deriveStateDirFromDbPathCore,
  governanceSnapshotWorkerOpts,
  initRuntimeMeta,
  latchMirrorFenceOnError,
  openEngineStore,
  readActiveRegistry,
  readInstanceConfig,
  readRuntimeMeta,
  readSafeRetireMetrics,
  withReadonlyViewDb,
} from "@capcli/engine";
import { validateResourceSimMocks } from "@capcli/io-server";
import {
  DiagCode,
  type RegistryJson,
  type SourceArchive,
  type StagedBundleArtifact,
  type VerifyOptions,
  type VerifyReport,
  type VerifyStageResult,
  createCapcliError,
  failCore,
  fromEntries,
  objectEntries,
  objectValues,
  optField,
  utf8Bytes,
  validateResourceSpec,
} from "@capcli/protocol";
import { joinPath, nowMs } from "@capcli/runtime";
import { collectPendingUpcasts, commitStagedBundleCutover } from "./apply.wire.js";
import { emitContractsDtsCore } from "./bundle.core.js";
import { buildBundleMetadata, loadAndBundleArtifacts, materializeBundleDir, stageArchiveToDir, writeContractsDts } from "./bundle.wire.js";
import { checkGoldenDiffCore } from "./diff.core.js";
import { checkSafeRetireCore } from "./graph.core.js";
import { toStageDiagnosticCore } from "./modules.core.js";
import { buildScenarioStorePath, runBundleScenarios } from "./scenario.wire.js";
import { cleanupStagingDir, readStagedSourceTexts } from "./staging.wire.js";
import { mergedCompileStageOf, parseStagedSources, runAstPurityStage, runCompileStage } from "./verify-compile.wire.js";
import { proveWorkspaceViews, runDeterminismStage, runViewsIsolationStage, validateExternalViewSpecCore } from "./verify-views.wire.js";
import type { ExtractedBundleArtifacts, ProvenViewEntry } from "./verify.types.js";

export const assembleVerifyReportCore = (
  staged: StagedBundleArtifact,
  stages: readonly VerifyStageResult[],
  inferredRights?: Readonly<Record<string, readonly string[]>>,
): VerifyReport => {
  const ok = stages.every((s) => s.ok);
  return {
    ok,
    bundle_sha256: staged.bundle_sha256,
    registry: staged.registry,
    contracts_dts: staged.contracts_dts,
    stages,
    ...(ok ? { staged_bundle: staged } : {}),
    ...optField("inferred_rights", inferredRights),
  };
};

function runResourcesStage(store: EngineStore, artifacts: ExtractedBundleArtifacts, startMs: number): VerifyStageResult {
  try {
    const config = readInstanceConfig(store);
    for (const spec of objectValues(artifacts.externalViews)) {
      const diags = validateExternalViewSpecCore(spec, artifacts.systemManifest.view_providers ?? []);
      const first = diags[0];
      if (first !== undefined) failCore(DiagCode.E_VERIFY_VIEW, first.remedy, "cell");
    }
    for (const res of objectValues(artifacts.resources)) {
      validateResourceSpec(res);
      validateResourceSimMocks(res);
      const ref = res.http.base_url_ref.replace(/^endpoint:\/\//, "");
      if (config.sim.mode !== "mock" && config.sim.mode !== "dry-run" && config.endpoints[ref] === undefined) {
        failCore(
          DiagCode.E_MISSING_SECRET,
          `missing endpoint binding ${res.http.base_url_ref} for resource ${res.id}; add endpoints.${ref} to instance.json, then run capcli init --refresh-surface to reload it`,
          "caller",
        );
      }
    }
    return { stage: "resources", ok: true, duration_ms: nowMs() - startMs, diagnostics: [] };
  } catch (err) {
    return {
      stage: "resources",
      ok: false,
      duration_ms: nowMs() - startMs,
      diagnostics: [toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_RESOURCE)],
    };
  }
}

interface SnapshotTailInput {
  readonly store: EngineStore;
  readonly snapStore: EngineStore;
  readonly stagingDir: string;
  readonly snapPath: string;
  readonly bundleDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly sliceCell?: string | undefined;
}

async function runSnapshotAndTailStages(input: SnapshotTailInput, startMs: number): Promise<readonly VerifyStageResult[]> {
  const { store, snapStore, stagingDir, snapPath, bundleDir, staged, artifacts, sliceCell } = input;
  const snapStart = startMs;
  const prevRegistry: RegistryJson | null = readActiveRegistry(store);
  const snapDiags =
    sliceCell !== undefined
      ? []
      : [
          ...checkSafeRetireCore(
            prevRegistry,
            staged.registry,
            readSafeRetireMetrics(snapStore),
            countLiveCellsByType(snapStore, [
              ...new Set([...Object.keys(prevRegistry?.cells ?? {}), ...Object.keys(staged.registry.cells)]),
            ]),
          ),
        ];
  try {
    const { cell_upgrades, signal_upgrades } = await collectPendingUpcasts(
      snapStore,
      bundleDir,
      staged.registry,
      artifacts.systemManifest.limits.timeout_ms,
    );
    await commitStagedBundleCutover({
      store: snapStore,
      staged,
      expected_base_sha: prevRegistry?.bundle_sha256 ?? null,
      cell_upgrades: cell_upgrades,
      signal_upgrades: signal_upgrades,
      now_ms: snapStart,
    });
  } catch (err) {
    snapDiags.push(toStageDiagnosticCore(err instanceof Error ? err : String(err), DiagCode.E_VERIFY_AST));
  }
  const snapStage: VerifyStageResult = {
    stage: "snapshot",
    ok: snapDiags.length === 0,
    duration_ms: nowMs() - snapStart,
    diagnostics: snapDiags,
  };
  const scenStart = nowMs();
  const scenPath = sliceCell === undefined ? await buildScenarioStorePath(stagingDir, snapStore, staged, snapStart) : snapPath;
  const scenRunDiags = sliceCell !== undefined ? [] : await runBundleScenarios(stagingDir, bundleDir, scenPath, artifacts, snapStart);
  const scenStage: VerifyStageResult = {
    stage: "scenarios",
    ok: scenRunDiags.length === 0,
    duration_ms: nowMs() - scenStart,
    diagnostics: scenRunDiags,
  };
  const goldStart = nowMs();
  const goldDiags = sliceCell !== undefined ? [] : checkGoldenDiffCore(prevRegistry, staged.registry);
  const goldStage: VerifyStageResult = {
    stage: "surface_golden",
    ok: true,
    requires_approval: goldDiags.length > 0,
    duration_ms: nowMs() - goldStart,
    diagnostics: goldDiags,
  };
  return [snapStage, scenStage, goldStage];
}

interface FullVerifyInput {
  readonly store: EngineStore;
  readonly stagingDir: string;
  readonly staged: StagedBundleArtifact;
  readonly artifacts: ExtractedBundleArtifacts;
  readonly compileStage: VerifyStageResult;
  readonly provenViews: Readonly<Record<string, ProvenViewEntry>>;
  readonly viewProofStage: VerifyStageResult;
  readonly inferredRights: Readonly<Record<string, readonly string[]>> | undefined;
  readonly sliceCell?: string | undefined;
}

interface VerifySnapshot {
  readonly snapStore: EngineStore;
  readonly snapPath: string;
  readonly liveCopy: boolean;
}

interface LiveEmptinessRow {
  readonly cells: number;
  readonly signals: number;
  readonly bundles: number;
  readonly active_bundle_sha: string | null;
}

const liveDbIsEmpty = (store: EngineStore): boolean => {
  const row = withReadonlyViewDb(store, (db) =>
    db.get<LiveEmptinessRow>(
      "SELECT (SELECT COUNT(*) FROM cells) AS cells, (SELECT COUNT(*) FROM signals) AS signals, (SELECT COUNT(*) FROM applied_bundles) AS bundles, (SELECT active_bundle_sha FROM runtime_meta WHERE id = 1) AS active_bundle_sha",
    ),
  );
  return row !== null && row.cells === 0 && row.signals === 0 && row.bundles === 0 && row.active_bundle_sha === null;
};

export function openVerifySnapshot(store: EngineStore, stagingDir: string, snapshotNowMs: number): VerifySnapshot {
  if (!liveDbIsEmpty(store)) {
    const snap = createBackupSnapshot(store, stagingDir, snapshotNowMs);
    return { snapStore: openEngineStore(snap.file_path, { kind: "bootstrap" }), snapPath: snap.file_path, liveCopy: true };
  }
  const snapPath = joinPath(stagingDir, "verify-snapshot.db");
  const snapStore = openEngineStore(snapPath, { kind: "bootstrap" });
  try {
    const meta = readRuntimeMeta(store);
    initRuntimeMeta(snapStore, meta.instance_id, meta.instance_config_json);
    try {
      assertMirrorNotFenced(store);
    } catch {
      latchMirrorFenceOnError(snapStore, createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "mirror fenced", culprit: "engine" }));
    }
  } catch (err) {
    snapStore.close();
    throw err;
  }
  return { snapStore, snapPath, liveCopy: false };
}

async function executeFullVerify(input: FullVerifyInput): Promise<VerifyReport> {
  const { store, stagingDir, staged, artifacts, compileStage, provenViews, viewProofStage, inferredRights, sliceCell } = input;
  materializeBundleDir(stagingDir, staged);
  const bundleDir = joinPath(stagingDir, staged.bundle_sha256);
  const workerOpts = governanceSnapshotWorkerOpts(store);
  const detStage = await runDeterminismStage(bundleDir, artifacts, nowMs(), workerOpts);
  const resStage = runResourcesStage(store, artifacts, nowMs());
  const { snapStore, snapPath } = openVerifySnapshot(store, stagingDir, nowMs());
  try {
    const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts, nowMs());
    const tailStages = await runSnapshotAndTailStages(
      { store, snapStore, stagingDir, snapPath, bundleDir, staged, artifacts, sliceCell },
      nowMs(),
    );
    return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
  } finally {
    snapStore.close();
  }
}

function collectBundleFiles(artifacts: ExtractedBundleArtifacts): Readonly<Record<string, Uint8Array>> {
  const cells = objectEntries(artifacts.cellModules).map(([id, entry]) => [`cells/${id}.js`, entry.workerJsBytes] as const);
  const views = objectEntries(artifacts.views).map(([id, v]) => [`views/${id}.sql`, utf8Bytes(v.sql)] as const);
  return fromEntries([...cells, ...views]);
}

function buildStagedBundle(
  archive: SourceArchive,
  stagingDir: string,
  artifacts: ExtractedBundleArtifacts,
  provenViews: Readonly<Record<string, ProvenViewEntry>>,
): StagedBundleArtifact {
  return buildBundleMetadata({
    archive,
    bundleDir: stagingDir,
    systemManifest: artifacts.systemManifest,
    cells: artifacts.registryCells,
    views: provenViews,
    resources: artifacts.resources,
    externalViews: artifacts.externalViews,
    cellJsFiles: collectBundleFiles(artifacts),
    vaultRefs: objectValues(artifacts.resources).flatMap((r) => r.vault_refs),
  });
}

function writeWorktreeContractsDts(options: VerifyOptions, staged: StagedBundleArtifact, artifacts: ExtractedBundleArtifacts): void {
  if (options.worktree_dir === undefined) return;
  const modules = artifacts.systemManifest.modules ?? [];
  const sliceModule = options.slice !== undefined && modules.some((entry) => entry.id === options.slice) ? options.slice : undefined;
  const contracts =
    sliceModule === undefined
      ? staged.contracts_dts
      : emitContractsDtsCore(staged.registry, { kind: "module", module_id: sliceModule }, modules);
  writeContractsDts(joinPath(options.worktree_dir, "contracts.d.ts"), contracts);
}

export async function verifySystemArchive(store: EngineStore, archive: SourceArchive, options: VerifyOptions): Promise<VerifyReport> {
  assertInstanceConfigNoDrift(store, deriveStateDirFromDbPathCore(store.dbPath));
  const stagingDir = stageArchiveToDir(archive);
  try {
    const sources = readStagedSourceTexts(stagingDir, options.slice);
    const parsed = parseStagedSources(sources);
    const astStage = runAstPurityStage(sources, parsed, options, nowMs());
    if (!astStage.ok) {
      const emptyStaged = buildBundleMetadata({
        archive,
        bundleDir: stagingDir,
        systemManifest: sources.systemManifest,
        cells: {},
        views: {},
        resources: {},
        externalViews: {},
        cellJsFiles: {},
        vaultRefs: [],
      });
      return assembleVerifyReportCore(emptyStaged, [astStage]);
    }
    const fullSources =
      options.slice !== undefined && options.slice.length > 0
        ? readStagedSourceTexts(stagingDir, options.slice, { collect_all: true })
        : sources;
    const artifacts = await loadAndBundleArtifacts(stagingDir, fullSources, options.slice, decodeResourceSpecCore);
    const { provenViews, stage: viewProofStage } = proveWorkspaceViews(artifacts, nowMs());
    const staged = buildStagedBundle(archive, stagingDir, artifacts, provenViews);
    if (!viewProofStage.ok) return assembleVerifyReportCore(staged, [astStage, viewProofStage]);
    writeContractsDts(joinPath(stagingDir, ".capcli", "worktree", "contracts.d.ts"), staged.contracts_dts);
    const compiled = runCompileStage(stagingDir, sources, parsed, artifacts, staged, options, nowMs());
    const mergedCompileStage = mergedCompileStageOf(archive, staged, options, compiled, artifacts);
    const inferred = options.infer_rights ? compiled.inferredRights : undefined;
    if (!mergedCompileStage.ok) return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
    if (options.contracts_only) {
      writeWorktreeContractsDts(options, staged, artifacts);
      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage], inferred);
    }
    if (options.fast) {
      writeWorktreeContractsDts(options, staged, artifacts);
      return assembleVerifyReportCore(staged, [astStage, mergedCompileStage, viewProofStage], inferred);
    }
    const report = await executeFullVerify({
      store,
      stagingDir,
      staged,
      artifacts,
      compileStage: mergedCompileStage,
      provenViews,
      viewProofStage,
      inferredRights: inferred,
      sliceCell: options.slice,
    });
    const fullStages = [astStage, ...report.stages];
    const fullReport = assembleVerifyReportCore(staged, fullStages, inferred);
    writeWorktreeContractsDts(options, staged, artifacts);
    if (fullReport.ok && options.bundles_dir !== undefined) materializeBundleDir(options.bundles_dir, staged);
    return fullReport;
  } finally {
    cleanupStagingDir(stagingDir);
  }
}
