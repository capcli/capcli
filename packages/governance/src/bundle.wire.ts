import {
  type ApplyOptions,
  CapcliDomainError,
  DiagCode,
  EXIT_CODES,
  type RegistryJson,
  type RuntimeEnv,
  type SourceArchive,
  type VaultRef,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  fromEntries,
  isArrayOf,
  isVaultRef,
  normalizeArchiveEntries,
  objectEntries,
  objectValues,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { join, normPosix, relativizeWorkspacePath, sha256Bytes, sha256Hex } from "@capcli/runtime";
import {
  materializeBundleDir,
  readBundleDirFiles,
  readBundleSigText,
  readBundleTrustEnv,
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
import { assertUnsignedBundleAllowed, resolveBundleTrust, signBundleFiles, verifyBundleFiles } from "./bundle-trust.wire.js";
import { reproveBundleViewsCore } from "./bundle-views-reprove.core.js";
import { bundleCellWorkers, loadStagedExports } from "./bundler.wire.js";
import { emitContractsDtsCore } from "./contracts-dts.core.js";
import {
  type ResourceSpecDecoder,
  buildCellModulesCore,
  entryPathsForCore,
  parseLoadedCellsCore,
  parseLoadedExternalViewsCore,
  parseLoadedResourcesCore,
} from "./loaded-cells.core.js";
import { resolveRepoPackagesDir, stageSourceArchive } from "./staging.wire.js";
import type { ExtractedBundleArtifacts, SignedStagedBundle, StagedSourceTexts } from "./verify.types.js";

/**
 * Registry/resource parsing is injected by the caller (engine
 * parseRegistryJsonCore / decodeResourceSpecCore): governance bundle IO
 * stays dumb bytes and never imports the engine parsers itself.
 */
export type RegistryParser = (registryText: string) => RegistryJson;

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchive(normalizeArchiveEntries(archive.entries), resolveRepoPackagesDir());
}

const stagedBundleFiles = (staged: SignedStagedBundle, preferDirFiles: boolean): Readonly<Record<string, Uint8Array>> => {
  if (preferDirFiles && staged.bundle_dir_files !== undefined) return staged.bundle_dir_files;
  return {
    "registry.json": utf8Bytes(staged.bundle_registry_text ?? canonicalizeJcs(staged.registry)),
    "contracts.d.ts": utf8Bytes(staged.contracts_dts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(staged.vault_refs)),
    ...staged.cell_js_files,
  };
};

export function signStagedBundle(stateDir: string, staged: SignedStagedBundle): string {
  return signBundleFiles(
    { bundleSha256: staged.bundle_sha256, files: stagedBundleFiles(staged, false) },
    resolveBundleTrust(stateDir, "apply"),
  );
}

export function verifyStagedBundleSignature(
  staged: SignedStagedBundle,
  stateDir?: string,
  preferDirFiles = true,
): { readonly unsigned: boolean; readonly sigText: string | null } {
  const sigText = staged.bundle_sig_json ?? readBundleSigText(staged.bundle_dir);
  const result = verifyBundleFiles(
    { bundleSha256: staged.bundle_sha256, files: stagedBundleFiles(staged, preferDirFiles), sigText },
    resolveBundleTrust(stateDir ?? null, "apply"),
  );
  return { unsigned: result.unsigned, sigText };
}

export function verifyHydratedBundleDir(
  bundlesDir: string,
  bundleSha: string,
  registryText: string,
  contractsDts: string,
  parseRegistry: RegistryParser,
): void {
  const dir = join(bundlesDir, bundleSha);
  const dirFiles = readBundleDirFiles(dir);
  const vaultRefs = collectVaultRefsCore(parseRegistry(registryText).resources);
  const files = {
    "registry.json": utf8Bytes(registryText),
    "contracts.d.ts": utf8Bytes(contractsDts),
    ...(dirFiles["vault_refs.json"] === undefined ? { "vault_refs.json": utf8Bytes(canonicalizeJcs(vaultRefs)) } : {}),
    ...dirFiles,
  };
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  verifyBundleFiles({ bundleSha256: bundleSha, files, sigText: readBundleSigText(dir) }, resolveBundleTrust(stateDir, "hydrate"));
}

const parseVaultRefsText = (refsText: string | null): readonly VaultRef[] => {
  if (refsText === null) return [];
  const rawRefs: unknown = parseJcs(refsText);
  return isArrayOf(rawRefs) ? rawRefs.flatMap((x): VaultRef[] => (typeof x === "string" && isVaultRef(x) ? [x] : [])) : [];
};

export function loadStagedBundle(bundlesDir: string, bundleSha: string, parseRegistry: RegistryParser): SignedStagedBundle {
  const bytes = readStagedBundleDir(bundlesDir, bundleSha);
  const registry = parseRegistry(bytes.registryText);
  if (registry.bundle_sha256 !== bundleSha)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `bundle sha mismatch for ${bundleSha}`, culprit: "engine" });
  const staged: SignedStagedBundle = {
    bundle_sha256: registry.bundle_sha256,
    bundle_dir: bytes.dir,
    registry,
    contracts_dts: bytes.contractsDts,
    cell_js_files: bytes.cellJsFiles,
    vault_refs: parseVaultRefsText(bytes.vaultRefsText),
    bundle_sig_json: bytes.sigText,
    bundle_dir_files: bytes.dirFiles,
    bundle_registry_text: bytes.registryText,
  };
  const { unsigned } = verifyStagedBundleSignature(staged, stateDirFromBundlesDir(bundlesDir));
  return { ...staged, bundle_unsigned: unsigned };
}

/**
 * Materialize + sign (or verify the carried signature) and return the bundle
 * carrying its signature and materialized dir. Callers exporting the bundle
 * must use the returned value: the input's bundle_dir is the ephemeral
 * staging dir, which holds no signature.
 */
export function materializeStagedBundle(bundlesDir: string, staged: SignedStagedBundle): SignedStagedBundle {
  materializeBundleDir(bundlesDir, staged);
  const stateDir = stateDirFromBundlesDir(bundlesDir);
  const bundleDir = join(bundlesDir, staged.bundle_sha256);
  if (typeof staged.bundle_sig_json === "string") {
    verifyStagedBundleSignature(staged, stateDir, false);
    writeBundleSig(bundleDir, staged.bundle_sig_json);
    return { ...staged, bundle_dir: bundleDir, bundle_unsigned: false };
  }
  const sigText = signStagedBundle(stateDir, staged);
  writeBundleSig(bundleDir, sigText);
  return { ...staged, bundle_dir: bundleDir, bundle_sig_json: sigText, bundle_unsigned: false };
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
  // Internal/display paths are POSIX-normalized on every platform, so
  // duplicate-definition diagnostics name cells/order/index.ts on Windows too.
  const displayPath = (filePath: string): string => normPosix(relativizeWorkspacePath(stagingDir, filePath));
  const loadedCells = parseLoadedCellsCore(loaded.rawCells, displayPath);
  const loadedResources = parseLoadedResourcesCore(loaded.rawResources, displayPath, decodeResource);
  const loadedExternalViews = parseLoadedExternalViewsCore(loaded.rawExternalViews, displayPath);
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? sliceCell : undefined;
  if (slice !== undefined && !Object.hasOwn(loadedCells, slice)) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      createDiagnostic({ code: DiagCode.E_VERIFY_SCOPE, remedy: `slice ${slice} not found`, culprit: "caller" }),
    );
  }
  const bundled = bundleCellWorkers(stagingDir, entryPathsForCore(loadedCells, slice));
  const sourceTextByPath = new Map<string, string>(objectValues(sources.cellSources).map((s) => [s.file_path, s.source_text]));
  const { cellModules, registryCells } = buildCellModulesCore(loadedCells, slice, sourceTextByPath, bundled);
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources,
    externalViews: loadedExternalViews,
    scenarioFiles: objectValues(sources.scenarioSources).map((s) => s.file_path),
  };
}

export type BundleMetadataInput = Omit<BundleSeedInput, "sha256Bytes"> & {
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
    contractsDts: emitContractsDtsCore(registry),
    cellJsFiles: canonicalFiles,
    vaultRefs,
  });
}

/**
 * Verify (or, when unsigned-but-allowed, sign) the bundle and re-prove its
 * views. Returns the bundle carrying the resulting signature material and
 * canonicalized view files; the input is never mutated.
 */
export function verifyReproveAndSignBundle(bundle: SignedStagedBundle, options: ApplyOptions, env: RuntimeEnv): SignedStagedBundle {
  const sigText = bundle.bundle_sig_json ?? readBundleSigText(bundle.bundle_dir);
  const signed = typeof sigText === "string";
  if (signed) verifyStagedBundleSignature({ ...bundle, bundle_sig_json: sigText }, options.stateDir);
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
  assertUnsignedBundleAllowed(env, env === "prod" ? false : readBundleTrustEnv().allowUnsigned, "apply");
  return { ...withFiles, bundle_sig_json: signStagedBundle(options.stateDir, withFiles), bundle_unsigned: false };
}

export const bundleArtifactsWithSig = (bundle: SignedStagedBundle): Readonly<Record<string, Uint8Array>> => {
  const dirFiles = bundle.bundle_dir_files;
  return {
    ...bundle.cell_js_files,
    "registry.json": dirFiles?.["registry.json"] ?? utf8Bytes(bundle.bundle_registry_text ?? canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": dirFiles?.["contracts.d.ts"] ?? utf8Bytes(bundle.contracts_dts),
    "vault_refs.json": dirFiles?.["vault_refs.json"] ?? utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
    ...(typeof bundle.bundle_sig_json === "string" ? { "bundle.sig.json": utf8Bytes(bundle.bundle_sig_json) } : {}),
  };
};
