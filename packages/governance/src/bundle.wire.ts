import {
  BUNDLE_SIG_FILENAME,
  type SignedStagedBundle,
  assertUnsignedBundleAllowedFromEnv,
  loadStagedBundle,
  readBundleSigText,
  resolveBundleTrust,
  signStagedBundle,
  stateDirFromBundlesDir,
  verifyBundleFiles,
  verifyStagedBundleSignature,
} from "@capcli/engine";
import {
  type ApplyOptions,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type RuntimeEnv,
  type SourceArchive,
  type StagedBundleArtifact,
  type VaultRef,
  assertSha256Hex,
  canonicalizeJcs,
  cmpLex,
  failCore,
  fromEntries,
  normPosix,
  normalizeArchiveEntries,
  objectEntries,
  objectValues,
  optField,
  utf8Bytes,
} from "@capcli/protocol";
import {
  ensureDir,
  joinPath,
  newTraceId,
  parentDir,
  pathExists,
  readFileBytes,
  readOptionalTextFile,
  relativizePath,
  removeTree,
  renameWithRetry,
  sha256Bytes,
  sha256Hex,
  walkArchiveEntries,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import {
  type BundleSeedInput,
  assembleStagedBundleCore,
  assertBundleViewsCanonicalCore,
  buildManifestSeedJsonCore,
  collectVaultRefsCore,
  emitRegistryJsonCore,
} from "./bundle.core.js";
import { emitContractsDtsCore } from "./bundle.core.js";
import {
  type LoadedCellDescriptor,
  type LoadedExternalViewsCore,
  type ResourceSpecDecoder,
  buildCellModulesCore,
  bundleCellWorkers,
  entryPathsForCore,
  loadStagedExports,
  parseLoadedCellsCore,
  parseLoadedExternalViewsCore,
  parseLoadedResourcesCore,
} from "./bundler.wire.js";
import {
  type ModuleIndexCore,
  assertNoDiagsCore,
  buildModuleIndexCore,
  checkEntityPrefixCore,
  checkModuleExportsResolveCore,
  diagCore,
} from "./modules.core.js";
import { resolveRepoPackagesDir, stageSourceArchive } from "./staging.wire.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

const PUBLIC_FILE_MODE = 0o644;

const bundleDirMatches = (dir: string, staged: StagedBundleArtifact): boolean => {
  try {
    const regText = readOptionalTextFile(joinPath(dir, "registry.json"));
    const dtsText = readOptionalTextFile(joinPath(dir, "contracts.d.ts"));
    const vaultRefsText = readOptionalTextFile(joinPath(dir, "vault_refs.json"));
    if (regText === null || dtsText === null || vaultRefsText === null) return false;
    if (regText !== canonicalizeJcs(staged.registry)) return false;
    if (dtsText !== staged.contracts_dts) return false;
    if (vaultRefsText !== canonicalizeJcs(staged.vault_refs)) return false;
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const existing = readFileBytes(joinPath(dir, rel), { maxBytes: bytes.byteLength + 1 });
      if (existing.byteLength !== bytes.byteLength) return false;
      for (let i = 0; i < bytes.byteLength; i += 1) if (existing[i] !== bytes[i]) return false;
    }
    const expected = new Set([
      "registry.json",
      "contracts.d.ts",
      "vault_refs.json",
      BUNDLE_SIG_FILENAME,
      ...Object.keys(staged.cell_js_files),
    ]);
    return walkArchiveEntries(dir).every((entry) => expected.has(entry.path));
  } catch {
    return false;
  }
};

export function materializeBundleDir(bundlesDir: string, staged: StagedBundleArtifact): void {
  assertSha256Hex(staged.bundle_sha256, "engine");
  const finalDir = joinPath(bundlesDir, staged.bundle_sha256);
  if (pathExists(finalDir) && bundleDirMatches(finalDir, staged)) return;
  ensureDir(bundlesDir);
  const tmpDir = joinPath(bundlesDir, `.${staged.bundle_sha256}.tmp-${newTraceId()}`);
  ensureDir(tmpDir);
  try {
    writeAtomicBytes(joinPath(tmpDir, "registry.json"), utf8Bytes(canonicalizeJcs(staged.registry)), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(joinPath(tmpDir, "contracts.d.ts"), utf8Bytes(staged.contracts_dts), { mode: PUBLIC_FILE_MODE });
    writeAtomicBytes(joinPath(tmpDir, "vault_refs.json"), utf8Bytes(canonicalizeJcs(staged.vault_refs)), { mode: PUBLIC_FILE_MODE });
    for (const [rel, bytes] of objectEntries(staged.cell_js_files)) {
      const dest = joinPath(tmpDir, rel);
      ensureDir(parentDir(dest));
      writeAtomicBytes(dest, bytes, { mode: PUBLIC_FILE_MODE });
    }
    if (pathExists(finalDir)) {
      const staleDir = joinPath(bundlesDir, `.${staged.bundle_sha256}.stale-${newTraceId()}`);
      renameWithRetry(finalDir, staleDir);
      try {
        renameWithRetry(tmpDir, finalDir);
      } catch (err) {
        renameWithRetry(staleDir, finalDir);
        throw err;
      }
      try {
        removeTree(staleDir);
      } catch (cleanupErr) {
        writeStderrJsonLog("bundle_stale_cleanup_failed", { dir: staleDir, error: String(cleanupErr) });
      }
    } else {
      renameWithRetry(tmpDir, finalDir);
    }
  } catch (err) {
    try {
      removeTree(tmpDir);
    } catch (cleanupErr) {
      writeStderrJsonLog("bundle_tmp_cleanup_failed", { dir: tmpDir, error: String(cleanupErr) });
    }
    throw err;
  }
}

export const writeContractsDts = (destFile: string, contracts_dts: string): void =>
  writeAtomicBytes(destFile, utf8Bytes(contracts_dts), { mode: 0o600 });

export const promotePublicSdkContracts = (bundlesDir: string, contracts_dts: string): void =>
  writeContractsDts(joinPath(parentDir(bundlesDir), "sdk", "contracts.d.ts"), contracts_dts);

export function readBundleDirFiles(bundle_dir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(bundle_dir)) out[entry.path] = entry.bytes;
  return out;
}

function writeBundleSig(bundle_dir: string, sigJson: string): void {
  writeAtomicBytes(joinPath(bundle_dir, BUNDLE_SIG_FILENAME), utf8Bytes(sigJson), { mode: PUBLIC_FILE_MODE });
}

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchive(normalizeArchiveEntries(archive.entries), resolveRepoPackagesDir());
}

export function verifyHydratedBundleDir(
  bundlesDir: string,
  bundleSha: string,
  registryText: string,
  contracts_dts: string,
  vault_refs: readonly VaultRef[],
  runtimeEnv: RuntimeEnv,
): void {
  const dir = joinPath(bundlesDir, bundleSha);
  const files = {
    ...readBundleDirFiles(dir),
    "registry.json": utf8Bytes(registryText),
    "contracts.d.ts": utf8Bytes(contracts_dts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(vault_refs)),
  };
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  verifyBundleFiles(
    { bundle_sha256: bundleSha, files, sig_text: readBundleSigText(dir) },
    resolveBundleTrust(stateDir, "hydrate", runtimeEnv),
  );
}

export function materializeStagedBundle(bundlesDir: string, staged: SignedStagedBundle, runtimeEnv: RuntimeEnv): SignedStagedBundle {
  if (typeof staged.bundle_sig_json !== "string" && staged.bundle_unsigned === true)
    assertUnsignedBundleAllowedFromEnv(runtimeEnv, "apply");
  materializeBundleDir(bundlesDir, staged);
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  const bundle_dir = joinPath(bundlesDir, staged.bundle_sha256);
  let signed: SignedStagedBundle;
  if (typeof staged.bundle_sig_json === "string") {
    verifyStagedBundleSignature(staged, stateDir, runtimeEnv);
    writeBundleSig(bundle_dir, staged.bundle_sig_json);
    signed = { ...staged, bundle_dir: bundle_dir, bundle_unsigned: false };
  } else {
    const sigText = signStagedBundle(stateDir, staged, runtimeEnv);
    writeBundleSig(bundle_dir, sigText);
    signed = { ...staged, bundle_dir: bundle_dir, bundle_sig_json: sigText, bundle_unsigned: false };
  }
  loadStagedBundle(bundlesDir, staged.bundle_sha256, runtimeEnv);
  return signed;
}

type LoadedCells = Readonly<Record<string, LoadedCellDescriptor>>;

type OwnersByPath = ReadonlyMap<string, string | undefined>;

interface LoadedEntityFact {
  readonly id: string;
  readonly owner: string | undefined;
  readonly path: string | undefined;
  readonly assertMeta?: (() => void) | undefined;
}

function assertLoadedEntitiesCore(
  index: ModuleIndexCore,
  kind: "cell" | "resource",
  entities: readonly LoadedEntityFact[],
  sourceRecords: Readonly<Record<string, { readonly file_path: string }>>,
  displayPath: (filePath: string) => string,
): void {
  const fileIdByPath = new Map(objectEntries(sourceRecords).map(([id, record]) => [record.file_path, id]));
  for (const entity of entities) {
    assertNoDiagsCore(checkEntityPrefixCore(index, kind, entity.id, entity.owner));
    entity.assertMeta?.();
    if (entity.owner !== undefined && entity.path !== undefined && fileIdByPath.get(entity.path) !== entity.id)
      failCore(DiagCode.E_VERIFY_COMPILE, `module ${kind} file ${displayPath(entity.path)} must be named for ${kind} ${entity.id}`, "cell");
  }
}

const loadedCellFacts = (index: ModuleIndexCore, loadedCells: LoadedCells, ownersByPath: OwnersByPath): readonly LoadedEntityFact[] =>
  objectEntries(loadedCells).map(([cellId, descriptor]) => {
    const owner = ownersByPath.get(descriptor.file_path);
    const metaModule = descriptor.manifest.meta?.["module"];
    return {
      id: cellId,
      owner,
      path: descriptor.file_path,
      assertMeta: () => {
        if (owner !== undefined && metaModule !== undefined && metaModule !== owner)
          failCore(
            DiagCode.E_VERIFY_COMPILE,
            `cell ${cellId} meta.module ${JSON.stringify(metaModule)} contradicts owning module ${owner}`,
            "cell",
          );
        if (owner === undefined && typeof metaModule === "string" && index.by_id.has(metaModule))
          failCore(
            DiagCode.E_VERIFY_COMPILE,
            `root cell ${cellId} meta.module ${JSON.stringify(metaModule)} claims module ownership`,
            "cell",
          );
      },
    };
  });

function assertLoadedExternalViews(index: ModuleIndexCore, loadedExternal: LoadedExternalViewsCore): void {
  for (const [key, spec] of objectEntries(loadedExternal.external_views)) {
    assertNoDiagsCore(checkEntityPrefixCore(index, "external view provider", spec.provider, loadedExternal.owners[key]));
  }
}

function sliceBundleCellIds(
  loadedCells: LoadedCells,
  ownersByPath: OwnersByPath,
  slice: string | undefined,
  sliceModule: string | undefined,
): ReadonlySet<string> | undefined {
  if (sliceModule !== undefined)
    return new Set(
      objectEntries(loadedCells)
        .filter(([, descriptor]) => ownersByPath.get(descriptor.file_path) === sliceModule)
        .map(([cellId]) => cellId),
    );
  if (slice === undefined) return undefined;
  if (!Object.hasOwn(loadedCells, slice))
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      diagCore(DiagCode.E_VERIFY_SCOPE, `slice ${slice} not found`, { culprit: "caller" }),
    );
  return new Set([slice]);
}

export async function loadAndBundleArtifacts(
  stagingDir: string,
  sources: StagedSourceTexts,
  slice_cell: string | undefined,
  decodeResource: ResourceSpecDecoder,
): Promise<ExtractedBundleArtifacts> {
  const cellFilePaths = objectValues(sources.cell_sources).map((s) => s.file_path);
  const resourceFilePaths = objectValues(sources.resource_sources).map((s) => s.file_path);
  const externalViewFilePaths = objectValues(sources.external_view_sources).map((s) => s.file_path);
  const loaded = await loadStagedExports(stagingDir, cellFilePaths, resourceFilePaths, externalViewFilePaths);
  const firstError = objectEntries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined) failCore(DiagCode.E_VERIFY_COMPILE, `${firstError[0]}: ${firstError[1]}`, "cell");
  const displayPath = (filePath: string): string => normPosix(relativizePath(stagingDir, filePath));
  const index = buildModuleIndexCore(sources.system_manifest.modules);
  const ownersByPath = new Map<string, string | undefined>([
    ...objectValues(sources.cell_sources).map((s) => [s.file_path, s.module_id] as const),
    ...objectValues(sources.resource_sources).map((s) => [s.file_path, s.module_id] as const),
    ...objectValues(sources.external_view_sources).map((s) => [s.file_path, s.module_id] as const),
  ]);
  const loadedCells = parseLoadedCellsCore(loaded.raw_cells, displayPath);
  assertLoadedEntitiesCore(index, "cell", loadedCellFacts(index, loadedCells, ownersByPath), sources.cell_sources, displayPath);
  const loadedResources = parseLoadedResourcesCore(loaded.raw_resources, displayPath, decodeResource, ownersByPath);
  assertLoadedEntitiesCore(
    index,
    "resource",
    objectEntries(loadedResources.owners).map(([id, owner]) => ({ id, owner, path: loadedResources.paths[id] })),
    sources.resource_sources,
    displayPath,
  );
  const loadedExternal = parseLoadedExternalViewsCore(loaded.raw_external_views, displayPath, ownersByPath);
  assertLoadedExternalViews(index, loadedExternal);
  const external_views = loadedExternal.external_views;
  const slice = slice_cell !== undefined && slice_cell.length > 0 ? slice_cell : undefined;
  const sliceModule = slice !== undefined && index.by_id.has(slice) ? slice : undefined;
  assertNoDiagsCore(
    checkModuleExportsResolveCore(
      index,
      {
        cells: new Set(Object.keys(loadedCells)),
        views: new Set(sources.views.map((view) => view.id)),
        external_views: new Set(Object.keys(external_views)),
        resources: new Set(Object.keys(loadedResources.resources)),
      },
      sliceModule,
    ),
  );
  const bundleCellIds = sliceBundleCellIds(loadedCells, ownersByPath, slice, sliceModule);
  const bundled = bundleCellWorkers(stagingDir, entryPathsForCore(loadedCells, bundleCellIds));
  const sourceTextByPath = new Map<string, string>(objectValues(sources.cell_sources).map((s) => [s.file_path, s.source_text]));
  const { cell_modules, registry_cells } = buildCellModulesCore(loadedCells, bundleCellIds, sourceTextByPath, bundled);
  return {
    system_manifest: sources.system_manifest,
    lib_file_locs: sources.lib_file_locs,
    cell_modules,
    registry_cells,
    views: fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources.resources,
    external_views,
    resource_owners: loadedResources.owners,
    scenario_files: objectValues(sources.scenario_sources).map((s) => ({
      file_path: s.file_path,
      ...optField("module_id", s.module_id),
    })),
  };
}

type BundleMetadataInput = Omit<BundleSeedInput, "sha256_bytes"> & {
  readonly bundle_dir: string;
  readonly cell_js_files: Readonly<Record<string, Uint8Array>>;
  readonly vault_refs: readonly VaultRef[];
};

export function buildBundleMetadata(input: BundleMetadataInput): SignedStagedBundle {
  const { archive, bundle_dir, system_manifest, cells, views, resources, external_views, cell_js_files, vault_refs } = input;
  const bundleSha = sha256Hex(
    buildManifestSeedJsonCore({ archive, system_manifest, cells, views, resources, external_views, sha256_bytes: sha256Bytes }),
  );
  const registry = emitRegistryJsonCore(bundleSha, system_manifest, cells, views, resources, external_views);
  const canonicalFiles: Record<string, Uint8Array> = { ...cell_js_files };
  for (const [viewId, entry] of objectEntries(views)) {
    if ("canonical_sql" in entry && typeof entry.canonical_sql === "string")
      canonicalFiles[`views/${viewId}.sql`] = utf8Bytes(entry.canonical_sql);
  }
  return assembleStagedBundleCore({
    bundle_sha256: bundleSha,
    bundle_dir,
    registry,
    contracts_dts: emitContractsDtsCore(registry, { kind: "public" }, system_manifest.modules),
    cell_js_files: canonicalFiles,
    vault_refs: [...new Set([...vault_refs, ...collectVaultRefsCore(resources)])].sort(cmpLex),
  });
}

export function verifyAndSignBundle(bundle: SignedStagedBundle, options: ApplyOptions, env: RuntimeEnv): SignedStagedBundle {
  const sigText = bundle.bundle_sig_json ?? readBundleSigText(bundle.bundle_dir);
  assertBundleViewsCanonicalCore(bundle);
  if (typeof sigText === "string") {
    verifyStagedBundleSignature({ ...bundle, bundle_sig_json: sigText }, options.state_dir, env);
    return { ...bundle, bundle_sig_json: sigText };
  }
  assertUnsignedBundleAllowedFromEnv(env, "apply");
  const unsigned: SignedStagedBundle = { ...bundle, bundle_sig_json: sigText };
  return { ...unsigned, bundle_sig_json: signStagedBundle(options.state_dir, unsigned, env), bundle_unsigned: false };
}

export const bundleArtifactsWithSig = (bundle: SignedStagedBundle): Readonly<Record<string, Uint8Array>> => ({
  ...bundle.cell_js_files,
  "registry.json": utf8Bytes(canonicalizeJcs(bundle.registry)),
  "contracts.d.ts": utf8Bytes(bundle.contracts_dts),
  "vault_refs.json": utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
  ...(typeof bundle.bundle_sig_json === "string" ? { "bundle.sig.json": utf8Bytes(bundle.bundle_sig_json) } : {}),
});
