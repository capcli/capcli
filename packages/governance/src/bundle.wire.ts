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
  normalizeArchiveEntries,
  objectEntries,
  objectValues,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { join, normPosix, relativizeWorkspacePath, sha256Bytes, sha256Hex } from "@capcli/runtime";
import { materializeBundleDir, readBundleDirFiles, readStagedBundleDir, stateDirFromBundlesDir } from "./bundle-fs.wire.js";
import {
  type BundleSeedInput,
  assembleStagedBundleCore,
  buildManifestSeedJsonCore,
  collectVaultRefsCore,
  emitRegistryJsonCore,
} from "./bundle-seed.core.js";
import { readBundleSigText, writeBundleSig } from "./bundle-sig-fs.wire.js";
import { assertUnsignedBundleAllowedFromEnv, resolveBundleTrust, signBundleFiles, verifyBundleFiles } from "./bundle-trust.wire.js";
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
  const dir = join(bundlesDir, bundleSha);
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
  const bundleDir = join(bundlesDir, staged.bundle_sha256);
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
