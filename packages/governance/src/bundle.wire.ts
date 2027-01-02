import { BUNDLE_SIG_FILENAME, parseStagedRegistryJson } from "@capcli/engine";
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
  isArrayOf,
  normPosix,
  normalizeArchiveEntries,
  objectEntries,
  objectValues,
  optField,
  parseJcs,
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
  rename,
  sha256Bytes,
  sha256Hex,
  walkArchiveEntries,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import { assertUnsignedBundleAllowedFromEnv, resolveBundleTrust, signBundleFiles, verifyBundleFiles } from "./bundle-trust.wire.js";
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
  type LoadedResourcesCore,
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
  type EntityStampCore,
  type ModuleIndexCore,
  assertNoDiagsCore,
  buildModuleIndexCore,
  checkEntityPrefixCore,
  checkModuleExportsResolveCore,
  deriveStampCore,
  diagCore,
} from "./modules.core.js";
import { resolveRepoPackagesDir, stageSourceArchive } from "./staging.wire.js";
import type { ExtractedBundleArtifacts, SignedStagedBundle, StagedSourceTexts } from "./verify.types.js";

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
      rename(finalDir, staleDir);
      try {
        rename(tmpDir, finalDir);
      } catch (err) {
        rename(staleDir, finalDir);
        throw err;
      }
      try {
        removeTree(staleDir);
      } catch (cleanupErr) {
        writeStderrJsonLog("bundle_stale_cleanup_failed", { dir: staleDir, error: String(cleanupErr) });
      }
    } else {
      rename(tmpDir, finalDir);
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

interface StagedBundleDirBytes {
  readonly dir: string;
  readonly registryText: string;
  readonly contractsDts: string;
  readonly vaultRefsText: string | null;
  readonly sigText: string | null;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
}

export function readStagedBundleDir(bundlesDir: string, bundleSha: string): StagedBundleDirBytes {
  assertSha256Hex(bundleSha, "caller");
  const dir = joinPath(bundlesDir, bundleSha);
  if (!pathExists(dir)) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing: ${dir} does not exist; run capcli verify first`, "caller");
  }
  const registryText = readOptionalTextFile(joinPath(dir, "registry.json"));
  if (registryText === null) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing registry.json in ${dir}; re-run capcli verify`, "caller");
  }
  const contractsDts = readOptionalTextFile(joinPath(dir, "contracts.d.ts"));
  if (contractsDts === null) {
    failCore(DiagCode.E_NEEDS_INPUT, `staged bundle ${bundleSha} missing contracts.d.ts in ${dir}; re-run capcli verify`, "caller");
  }
  const cellJsFiles: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(dir)) {
    if (
      (entry.path.startsWith("cells/") && entry.path.endsWith(".js")) ||
      (entry.path.startsWith("views/") && entry.path.endsWith(".sql"))
    ) {
      cellJsFiles[entry.path] = entry.bytes;
    } else if (!["registry.json", "contracts.d.ts", "vault_refs.json", BUNDLE_SIG_FILENAME].includes(entry.path)) {
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `staged bundle ${bundleSha} carries unexpected file ${entry.path}; refusing unverified bundle bytes`,
        "caller",
      );
    }
  }
  return {
    dir,
    registryText,
    contractsDts,
    vaultRefsText: readOptionalTextFile(joinPath(dir, "vault_refs.json")),
    sigText: readOptionalTextFile(joinPath(dir, BUNDLE_SIG_FILENAME)),
    cellJsFiles,
  };
}

export const writeContractsDts = (destFile: string, contractsDts: string): void =>
  writeAtomicBytes(destFile, utf8Bytes(contractsDts), { mode: 0o600 });

export const promotePublicSdkContracts = (bundlesDir: string, contractsDts: string): void =>
  writeContractsDts(joinPath(parentDir(bundlesDir), "sdk", "contracts.d.ts"), contractsDts);

export function readBundleDirFiles(bundleDir: string): Readonly<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(bundleDir)) out[entry.path] = entry.bytes;
  return out;
}

export const stateDirFromBundlesDir = (bundlesDir: string): string => parentDir(parentDir(bundlesDir));

function writeBundleSig(bundleDir: string, sigJson: string): void {
  writeAtomicBytes(joinPath(bundleDir, BUNDLE_SIG_FILENAME), utf8Bytes(sigJson), { mode: PUBLIC_FILE_MODE });
}

export const readBundleSigText = (bundleDir: string): string | null => readOptionalTextFile(joinPath(bundleDir, BUNDLE_SIG_FILENAME));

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
    { bundle_sha256: staged.bundle_sha256, files: stagedBundleFiles(staged) },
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
    { bundle_sha256: staged.bundle_sha256, files: stagedBundleFiles(staged), sigText },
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
    { bundle_sha256: bundleSha, files, sigText: readBundleSigText(dir) },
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
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `staged bundle ${bundleSha} vault_refs.json is not a vault ref list; refusing tampered bundle bytes`,
      "caller",
    );
  return [...new Set(parsed)].sort(cmpLex);
};

export function loadStagedBundle(bundlesDir: string, bundleSha: string, runtimeEnv: RuntimeEnv): SignedStagedBundle {
  const bytes = readStagedBundleDir(bundlesDir, bundleSha);
  const registry = parseStagedRegistryJson(bytes.registryText, bundleSha);
  const registryVaultRefs = collectVaultRefsCore(registry.resources);
  const vaultRefs = bytes.vaultRefsText === null ? registryVaultRefs : parseVaultRefsText(bytes.vaultRefsText, bundleSha);
  if (registryVaultRefs.some((ref) => !vaultRefs.includes(ref))) {
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `staged bundle ${bundleSha} vault_refs.json omits registry vault refs; refusing tampered bundle bytes`,
      "caller",
    );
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
    const metaModule = descriptor.manifest.meta?.["module"];
    if (owner !== undefined && metaModule !== undefined && metaModule !== owner)
      failCore(
        DiagCode.E_VERIFY_COMPILE,
        `cell ${cellId} meta.module ${JSON.stringify(metaModule)} contradicts owning module ${owner}`,
        "cell",
      );
    if (owner === undefined && typeof metaModule === "string" && index.by_id.has(metaModule))
      failCore(DiagCode.E_VERIFY_COMPILE, `root cell ${cellId} meta.module ${JSON.stringify(metaModule)} claims module ownership`, "cell");
    if (owner !== undefined && cellFileIdByPath.get(descriptor.file_path) !== cellId)
      failCore(DiagCode.E_VERIFY_COMPILE, `module cell file ${displayPath(descriptor.file_path)} must be named for cell ${cellId}`, "cell");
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
      failCore(DiagCode.E_VERIFY_COMPILE, `module resource file ${displayPath(path)} must be named for resource ${resourceId}`, "cell");
  }
}

function assertLoadedExternalViews(index: ModuleIndexCore, loadedExternal: LoadedExternalViewsCore): void {
  for (const [key, spec] of objectEntries(loadedExternal.externalViews)) {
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
  sliceCell: string | undefined,
  decodeResource: ResourceSpecDecoder,
): Promise<ExtractedBundleArtifacts> {
  const cellFilePaths = objectValues(sources.cellSources).map((s) => s.file_path);
  const resourceFilePaths = objectValues(sources.resourceSources).map((s) => s.file_path);
  const externalViewFilePaths = objectValues(sources.externalViewSources).map((s) => s.file_path);
  const loaded = await loadStagedExports(stagingDir, cellFilePaths, resourceFilePaths, externalViewFilePaths);
  const firstError = objectEntries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined) failCore(DiagCode.E_VERIFY_COMPILE, `${firstError[0]}: ${firstError[1]}`, "cell");
  const displayPath = (filePath: string): string => normPosix(relativizePath(stagingDir, filePath));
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
  assertLoadedExternalViews(index, loadedExternal);
  const externalViews = loadedExternal.externalViews;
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
      ...optField("module_id", s.module_id),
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
