import { parseStagedRegistryJson } from "@capcli/engine";
import {
  type ApplyOptions,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type RuntimeEnv,
  type SourceArchive,
  type VaultRef,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  fromEntries,
  isArrayOf,
  normPosix,
  normalizeArchiveEntries,
  objectEntries,
  objectValues,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { joinPath, relativizeWorkspacePath, sha256Bytes, sha256Hex } from "@capcli/runtime";
import {
  materializeBundleDir,
  readBundleDirFiles,
  readBundleSigText,
  readStagedBundleDir,
  stateDirFromBundlesDir,
  writeBundleSig,
} from "./bundle-fs.wire.js";
import {
  type BundleSeedInput,
  assembleStagedBundleCore,
  buildManifestSeedJsonCore,
  collectVaultRefsCore,
  emitRegistryJsonCore,
} from "./bundle-seed.core.js";
import { assertUnsignedBundleAllowedFromEnv, resolveBundleTrust, signBundleFiles, verifyBundleFiles } from "./bundle-trust.wire.js";
import { reproveBundleViewsCore } from "./bundle-views-reprove.core.js";
import { bundleCellWorkers, loadStagedExports } from "./bundler.wire.js";
import { emitContractsDtsCore } from "./contracts-dts.core.js";
import {
  type LoadedCellDescriptor,
  type LoadedExternalViewsCore,
  type LoadedResourcesCore,
  type ResourceSpecDecoder,
  buildCellModulesCore,
  entryPathsForCore,
  parseLoadedCellsCore,
  parseLoadedExternalViewsCore,
  parseLoadedResourcesCore,
} from "./loaded-cells.core.js";
import {
  type EntityStampCore,
  type ModuleIndexCore,
  assertNoDiagsCore,
  buildModuleIndexCore,
  checkEntityPrefixCore,
  checkModuleExportsResolveCore,
  checkSelfDeclaredStampCore,
  deriveStampCore,
} from "./modules.core.js";
import { resolveRepoPackagesDir, stageSourceArchive } from "./staging.wire.js";
import type { ExtractedBundleArtifacts, SignedStagedBundle, StagedSourceTexts } from "./verify.types.js";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchive(normalizeArchiveEntries(archive.entries), resolveRepoPackagesDir());
}

const stagedBundleFiles = (staged: SignedStagedBundle): Readonly<Record<string, Uint8Array>> => ({
  ...staged.cell_js_files,
  "registry.json": utf8Bytes(canonicalizeJcs(staged.registry)),
  "contracts.d.ts": utf8Bytes(staged.contracts_dts),
  "vault_refs.json": utf8Bytes(canonicalizeJcs(staged.vault_refs)),
});

export function signStagedBundle(stateDir: string, staged: SignedStagedBundle, runtimeEnv: RuntimeEnv): string {
  return signBundleFiles(
    { bundleSha256: staged.bundle_sha256, files: stagedBundleFiles(staged) },
    resolveBundleTrust(stateDir, "apply", runtimeEnv),
  );
}

export function verifyStagedBundleSignature(
  staged: SignedStagedBundle,
  stateDir: string | null,
  runtimeEnv: RuntimeEnv,
): { readonly unsigned: boolean; readonly sigText: string | null } {
  const sigText = staged.bundle_sig_json ?? readBundleSigText(staged.bundle_dir);
  const result = verifyBundleFiles(
    { bundleSha256: staged.bundle_sha256, files: stagedBundleFiles(staged), sigText },
    resolveBundleTrust(stateDir, "apply", runtimeEnv),
  );
  return { unsigned: result.unsigned, sigText };
}

export function verifyHydratedBundleDir(
  bundlesDir: string,
  bundleSha: string,
  registryText: string,
  contractsDts: string,
  vaultRefs: readonly VaultRef[],
  runtimeEnv: RuntimeEnv,
): void {
  const dir = joinPath(bundlesDir, bundleSha);
  const files = {
    ...readBundleDirFiles(dir),
    "registry.json": utf8Bytes(registryText),
    "contracts.d.ts": utf8Bytes(contractsDts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(vaultRefs)),
  };
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  verifyBundleFiles(
    { bundleSha256: bundleSha, files, sigText: readBundleSigText(dir) },
    resolveBundleTrust(stateDir, "hydrate", runtimeEnv),
  );
}

const parseVaultRefsText = (text: string, bundleSha: string): readonly VaultRef[] => {
  let parsed: unknown;
  try {
    parsed = parseJcs(text);
  } catch {
    parsed = null;
  }
  if (!isArrayOf(parsed) || !parsed.every((ref): ref is VaultRef => typeof ref === "string" && ref.startsWith("vault://")))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `staged bundle ${bundleSha} vault_refs.json is not a vault ref list; refusing tampered bundle bytes`,
      culprit: "caller",
    });
  return [...new Set(parsed)].sort(cmpLex);
};

export function loadStagedBundle(bundlesDir: string, bundleSha: string, runtimeEnv: RuntimeEnv): SignedStagedBundle {
  const bytes = readStagedBundleDir(bundlesDir, bundleSha);
  const registry = parseStagedRegistryJson(bytes.registryText, bundleSha);
  const registryVaultRefs = collectVaultRefsCore(registry.resources);
  const vaultRefs = bytes.vaultRefsText === null ? registryVaultRefs : parseVaultRefsText(bytes.vaultRefsText, bundleSha);
  if (registryVaultRefs.some((ref) => !vaultRefs.includes(ref))) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `staged bundle ${bundleSha} vault_refs.json omits registry vault refs; refusing tampered bundle bytes`,
      culprit: "caller",
    });
  }
  const staged: SignedStagedBundle = {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: bytes.dir,
    registry,
    contracts_dts: bytes.contractsDts,
    cell_js_files: bytes.cellJsFiles,
    vault_refs: vaultRefs,
    bundle_sig_json: bytes.sigText,
  };
  const { unsigned } = verifyStagedBundleSignature(staged, stateDirFromBundlesDir(bundlesDir), runtimeEnv);
  return { ...staged, bundle_unsigned: unsigned };
}

export function materializeStagedBundle(bundlesDir: string, staged: SignedStagedBundle, runtimeEnv: RuntimeEnv): SignedStagedBundle {
  if (typeof staged.bundle_sig_json !== "string" && staged.bundle_unsigned === true)
    assertUnsignedBundleAllowedFromEnv(runtimeEnv, "apply");
  materializeBundleDir(bundlesDir, staged);
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  const bundleDir = joinPath(bundlesDir, staged.bundle_sha256);
  let signed: SignedStagedBundle;
  if (typeof staged.bundle_sig_json === "string") {
    verifyStagedBundleSignature(staged, stateDir, runtimeEnv);
    writeBundleSig(bundleDir, staged.bundle_sig_json);
    signed = { ...staged, bundle_dir: bundleDir, bundle_unsigned: false };
  } else {
    const sigText = signStagedBundle(stateDir, staged, runtimeEnv);
    writeBundleSig(bundleDir, sigText);
    signed = { ...staged, bundle_dir: bundleDir, bundle_sig_json: sigText, bundle_unsigned: false };
  }
  loadStagedBundle(bundlesDir, staged.bundle_sha256, runtimeEnv);
  return signed;
}

type LoadedCells = Readonly<Record<string, LoadedCellDescriptor>>;

type OwnersByPath = ReadonlyMap<string, string | undefined>;

function stampLoadedCells(
  index: ModuleIndexCore,
  loadedCells: LoadedCells,
  ownersByPath: OwnersByPath,
  cellFileIdByPath: ReadonlyMap<string, string>,
  displayPath: (filePath: string) => string,
): ReadonlyMap<string, EntityStampCore | undefined> {
  const stampsByCellId = new Map<string, EntityStampCore | undefined>();
  for (const [cellId, descriptor] of objectEntries(loadedCells)) {
    const owner = ownersByPath.get(descriptor.file_path);
    assertNoDiagsCore(checkEntityPrefixCore(index, "cell", cellId, owner));
    const stamp = deriveStampCore(index, "cells", cellId, owner);
    assertNoDiagsCore(checkSelfDeclaredStampCore(`cell ${cellId}`, descriptor.manifest, stamp));
    const metaModule = descriptor.manifest.meta?.["module"];
    if (owner !== undefined && metaModule !== undefined && metaModule !== owner)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `cell ${cellId} meta.module ${JSON.stringify(metaModule)} contradicts owning module ${owner}`,
        culprit: "cell",
      });
    if (owner === undefined && typeof metaModule === "string" && index.by_id.has(metaModule))
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `root cell ${cellId} meta.module ${JSON.stringify(metaModule)} claims module ownership`,
        culprit: "cell",
      });
    if (owner !== undefined && cellFileIdByPath.get(descriptor.file_path) !== cellId)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `module cell file ${displayPath(descriptor.file_path)} must be named for cell ${cellId}`,
        culprit: "cell",
      });
    stampsByCellId.set(cellId, stamp);
  }
  return stampsByCellId;
}

function assertLoadedResourcesCore(
  index: ModuleIndexCore,
  loadedResources: LoadedResourcesCore,
  resourceFileIdByPath: ReadonlyMap<string, string>,
  displayPath: (filePath: string) => string,
): void {
  for (const [resourceId, owner] of objectEntries(loadedResources.owners)) {
    assertNoDiagsCore(checkEntityPrefixCore(index, "resource", resourceId, owner));
    const path = loadedResources.paths[resourceId];
    if (owner !== undefined && path !== undefined && resourceFileIdByPath.get(path) !== resourceId)
      throw createCapcliError({
        code: DiagCode.E_VERIFY_COMPILE,
        remedy: `module resource file ${displayPath(path)} must be named for resource ${resourceId}`,
        culprit: "cell",
      });
  }
}

function stampLoadedExternalViewsCoreViews(
  index: ModuleIndexCore,
  loadedExternal: LoadedExternalViewsCore,
): LoadedExternalViewsCore["externalViews"] {
  const externalViews: Record<string, LoadedExternalViewsCore["externalViews"][string]> = {};
  for (const [key, spec] of objectEntries(loadedExternal.externalViews)) {
    const owner = loadedExternal.owners[key];
    assertNoDiagsCore(checkEntityPrefixCore(index, "external view provider", spec.provider, owner));
    const stamp = deriveStampCore(index, "external_views", key, owner);
    assertNoDiagsCore(checkSelfDeclaredStampCore(`external view ${key}`, spec, stamp));
    externalViews[key] = stamp === undefined ? spec : { ...spec, module: stamp.module, visibility: stamp.visibility };
  }
  return externalViews;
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
      createDiagnostic({ code: DiagCode.E_VERIFY_SCOPE, remedy: `slice ${slice} not found`, culprit: "caller" }),
    );
  return new Set([slice]);
}

export async function loadAndBundleArtifacts(
  stagingDir: string,
  sources: StagedSourceTexts,
  sliceCell: string | undefined,
  decodeResource: ResourceSpecDecoder,
): Promise<ExtractedBundleArtifacts> {
  const cellFilePaths = objectValues(sources.cellSources).map((s) => s.file_path);
  const resourceFilePaths = objectValues(sources.resourceSources).map((s) => s.file_path);
  const externalViewFilePaths = objectValues(sources.externalViewSources).map((s) => s.file_path);
  const loaded = await loadStagedExports(stagingDir, cellFilePaths, resourceFilePaths, externalViewFilePaths);
  const firstError = objectEntries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined)
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: `${firstError[0]}: ${firstError[1]}`, culprit: "cell" });
  const displayPath = (filePath: string): string => normPosix(relativizeWorkspacePath(stagingDir, filePath));
  const index = buildModuleIndexCore(sources.systemManifest.modules);
  const ownersByPath = new Map<string, string | undefined>([
    ...objectValues(sources.cellSources).map((s) => [s.file_path, s.module_id] as const),
    ...objectValues(sources.resourceSources).map((s) => [s.file_path, s.module_id] as const),
    ...objectValues(sources.externalViewSources).map((s) => [s.file_path, s.module_id] as const),
  ]);
  const loadedCells = parseLoadedCellsCore(loaded.rawCells, displayPath);
  const cellFileIdByPath = new Map(objectEntries(sources.cellSources).map(([id, s]) => [s.file_path, id]));
  const stampsByCellId = stampLoadedCells(index, loadedCells, ownersByPath, cellFileIdByPath, displayPath);
  const loadedResources = parseLoadedResourcesCore(loaded.rawResources, displayPath, decodeResource, ownersByPath);
  const resourceFileIdByPath = new Map(objectEntries(sources.resourceSources).map(([id, s]) => [s.file_path, id]));
  assertLoadedResourcesCore(index, loadedResources, resourceFileIdByPath, displayPath);
  const loadedExternal = parseLoadedExternalViewsCore(loaded.rawExternalViews, displayPath, ownersByPath);
  const externalViews = stampLoadedExternalViewsCoreViews(index, loadedExternal);
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? sliceCell : undefined;
  const sliceModule = slice !== undefined && index.by_id.has(slice) ? slice : undefined;
  assertNoDiagsCore(
    checkModuleExportsResolveCore(
      index,
      {
        cells: new Set(Object.keys(loadedCells)),
        views: new Set(sources.views.map((view) => view.id)),
        external_views: new Set(Object.keys(externalViews)),
        resources: new Set(Object.keys(loadedResources.resources)),
      },
      sliceModule,
    ),
  );
  const bundleCellIds = sliceBundleCellIds(loadedCells, ownersByPath, slice, sliceModule);
  const bundled = bundleCellWorkers(stagingDir, entryPathsForCore(loadedCells, bundleCellIds));
  const sourceTextByPath = new Map<string, string>(objectValues(sources.cellSources).map((s) => [s.file_path, s.source_text]));
  const { cellModules, registryCells } = buildCellModulesCore(loadedCells, bundleCellIds, sourceTextByPath, bundled, stampsByCellId);
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources.resources,
    externalViews,
    resourceOwners: loadedResources.owners,
    scenarioFiles: objectValues(sources.scenarioSources).map((s) => ({
      file_path: s.file_path,
      ...(s.module_id !== undefined ? { module_id: s.module_id } : {}),
    })),
  };
}

type BundleMetadataInput = Omit<BundleSeedInput, "sha256Bytes"> & {
  readonly bundleDir: string;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly vaultRefs: readonly VaultRef[];
};

export function buildBundleMetadata(input: BundleMetadataInput): SignedStagedBundle {
  const { archive, bundleDir, systemManifest, cells, views, resources, externalViews, cellJsFiles, vaultRefs } = input;
  const bundleSha = sha256Hex(buildManifestSeedJsonCore({ archive, systemManifest, cells, views, resources, externalViews, sha256Bytes }));
  const registry = emitRegistryJsonCore(bundleSha, systemManifest, cells, views, resources, externalViews);
  const canonicalFiles: Record<string, Uint8Array> = { ...cellJsFiles };
  for (const [viewId, entry] of objectEntries(views)) {
    if ("canonical_sql" in entry && typeof entry.canonical_sql === "string")
      canonicalFiles[`views/${viewId}.sql`] = utf8Bytes(entry.canonical_sql);
  }
  return assembleStagedBundleCore({
    bundleSha,
    bundleDir,
    registry,
    contractsDts: emitContractsDtsCore(registry, { kind: "public" }, systemManifest.modules),
    cellJsFiles: canonicalFiles,
    vaultRefs: [...new Set([...vaultRefs, ...collectVaultRefsCore(resources)])].sort(cmpLex),
  });
}

export function verifyReproveAndSignBundle(bundle: SignedStagedBundle, options: ApplyOptions, env: RuntimeEnv): SignedStagedBundle {
  const sigText = bundle.bundle_sig_json ?? readBundleSigText(bundle.bundle_dir);
  const signed = typeof sigText === "string";
  if (signed) verifyStagedBundleSignature({ ...bundle, bundle_sig_json: sigText }, options.stateDir, env);
  const reproved = reproveBundleViewsCore(bundle);
  if (reproved.changed && signed) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "signed bundle view SQL is not in canonical proven form",
      culprit: "engine",
    });
  }
  const withFiles: SignedStagedBundle = { ...bundle, cell_js_files: reproved.cellJsFiles, bundle_sig_json: sigText };
  if (signed) return withFiles;
  assertUnsignedBundleAllowedFromEnv(env, "apply");
  return { ...withFiles, bundle_sig_json: signStagedBundle(options.stateDir, withFiles, env), bundle_unsigned: false };
}

export const bundleArtifactsWithSig = (bundle: SignedStagedBundle): Readonly<Record<string, Uint8Array>> => ({
  ...bundle.cell_js_files,
  "registry.json": utf8Bytes(canonicalizeJcs(bundle.registry)),
  "contracts.d.ts": utf8Bytes(bundle.contracts_dts),
  "vault_refs.json": utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
  ...(typeof bundle.bundle_sig_json === "string" ? { "bundle.sig.json": utf8Bytes(bundle.bundle_sig_json) } : {}),
});
