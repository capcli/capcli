import {
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  parseRegistryJson,
  sha256Bytes,
  sha256Hex,
  signEd25519Sync,
  stderrLog,
  verifyEd25519Sync,
} from "@capcli/engine";
import {
  CapcliDomainError,
  EXIT_CODES,
  type RegistryCellEntry,
  type RegistryViewEntry,
  type ResourceSpec,
  type SourceArchive,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  normalizeArchiveEntriesCore,
} from "@capcli/protocol";
import {
  assertBundleSigningKeyModeAdapter,
  localBundleSigningKeyPathAdapter,
  materializeBundleDirAdapter,
  readBundleDirFilesAdapter,
  readBundleSigTextAdapter,
  readBundleSigningKeyAdapter,
  readBundleTrustEnvAdapter,
  readInstanceEnvAdapter,
  readStagedBundleDirAdapter,
  stateDirFromBundlesDirAdapter,
  writeBundleSigAdapter,
  writeBundleSigningKeyAdapter,
} from "./bundle-fs.adapter.js";
import { signBundleFilesCore, verifyBundleFilesCore } from "./bundle-manifest.core.js";
import type { BundleTrustDeps } from "./bundle-manifest.types.js";
import {
  buildCellModulesCore,
  buildManifestSeedJsonCore,
  collectVaultRefsCore,
  emitRegistryJsonCore,
  entryPathsForCore,
  parseLoadedCellsCore,
  parseLoadedResourcesCore,
} from "./bundle-seed.core.js";
import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter.js";
import { assembleStagedBundleCore, emitContractsDtsCore } from "./contracts-dts.core.js";
import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchiveEntriesCore(archive.entries), resolveRepoPackagesDirAdapter());
}

const bundleTrustDeps = (stateDir?: string): BundleTrustDeps => {
  const env = readBundleTrustEnvAdapter();
  return {
    sha256Bytes,
    sign: signEd25519Sync,
    verify: verifyEd25519Sync,
    derivePublicKey: (pem) => deriveEd25519PublicKeySync(pem).publicKeyBase64,
    normalizePublicKey: normalizeEd25519PublicKeySync,
    generateKeyPair: generateEd25519KeyPairSync,
    readKey: readBundleSigningKeyAdapter,
    writeKey: writeBundleSigningKeyAdapter,
    assertKeyMode: assertBundleSigningKeyModeAdapter,
    audit: (event, bundleSha256) => stderrLog(event, { bundle_sha256: bundleSha256 }),
    pinnedPublicKey: env.pinnedPublicKey,
    signingKeyPath: env.signingKeyPath,
    allowUnsigned: env.allowUnsigned,
    runtimeEnv: readInstanceEnvAdapter(stateDir ?? null),
  };
};

const artifactProp = (staged: StagedBundleArtifact, key: string): string | object | null => {
  const value: string | object | null | undefined = Object.getOwnPropertyDescriptor(staged, key)?.value;
  return value ?? null;
};

const stagedBundleFiles = (staged: StagedBundleArtifact, preferDirFiles: boolean): Readonly<Record<string, Uint8Array>> => {
  const dirFiles = preferDirFiles ? artifactProp(staged, "bundle_dir_files") : null;
  if (typeof dirFiles === "object" && dirFiles !== null) {
    return Object.fromEntries(Object.entries(dirFiles).filter((entry): entry is [string, Uint8Array] => entry[1] instanceof Uint8Array));
  }
  const enc = new TextEncoder();
  const registryText = artifactProp(staged, "bundle_registry_text");
  return {
    "registry.json": enc.encode(typeof registryText === "string" ? registryText : canonicalizeJcs(staged.registry)),
    "contracts.d.ts": enc.encode(staged.contracts_dts),
    "vault_refs.json": enc.encode(canonicalizeJcs(staged.vault_refs)),
    ...staged.cell_js_files,
  };
};

export function signStagedBundle(stateDir: string, staged: StagedBundleArtifact): string {
  const sigText = signBundleFilesCore(
    {
      bundleSha256: staged.bundle_sha256,
      files: stagedBundleFiles(staged, false),
      localKeyPath: localBundleSigningKeyPathAdapter(stateDir),
    },
    bundleTrustDeps(stateDir),
  );
  Object.assign(staged, { bundle_sig_json: sigText, bundle_unsigned: false });
  return sigText;
}

export function verifyStagedBundleSignature(staged: StagedBundleArtifact, stateDir?: string, preferDirFiles = true): void {
  const sigProp = artifactProp(staged, "bundle_sig_json");
  const sigText = typeof sigProp === "string" ? sigProp : readBundleSigTextAdapter(staged.bundle_dir);
  const result = verifyBundleFilesCore(
    {
      bundleSha256: staged.bundle_sha256,
      files: stagedBundleFiles(staged, preferDirFiles),
      localKeyPath: stateDir !== undefined ? localBundleSigningKeyPathAdapter(stateDir) : null,
      sigText,
    },
    bundleTrustDeps(stateDir),
  );
  Object.assign(staged, { bundle_sig_json: sigText, bundle_unsigned: result.unsigned });
}

export function verifyHydratedBundleDir(bundlesDir: string, bundleSha: string, registryText: string, contractsDts: string): void {
  const dir = `${bundlesDir}/${bundleSha}`;
  const enc = new TextEncoder();
  const dirFiles = readBundleDirFilesAdapter(dir);
  const vaultRefs = collectVaultRefsCore(parseRegistryJson(registryText).resources);
  const files = {
    "registry.json": enc.encode(registryText),
    "contracts.d.ts": enc.encode(contractsDts),
    ...(dirFiles["vault_refs.json"] === undefined ? { "vault_refs.json": enc.encode(canonicalizeJcs(vaultRefs)) } : {}),
    ...dirFiles,
  };
  verifyBundleFilesCore(
    {
      bundleSha256: bundleSha,
      files,
      localKeyPath: localBundleSigningKeyPathAdapter(stateDirFromBundlesDirAdapter(bundlesDir)),
      sigText: readBundleSigTextAdapter(dir),
    },
    bundleTrustDeps(stateDirFromBundlesDirAdapter(bundlesDir)),
  );
}

export function loadStagedBundle(bundlesDir: string, bundleSha: string): StagedBundleArtifact {
  const staged = readStagedBundleDirAdapter(bundlesDir, bundleSha);
  verifyStagedBundleSignature(staged, stateDirFromBundlesDirAdapter(bundlesDir));
  return staged;
}

export function materializeStagedBundle(bundlesDir: string, staged: StagedBundleArtifact): void {
  materializeBundleDirAdapter(bundlesDir, staged);
  const stateDir = stateDirFromBundlesDirAdapter(bundlesDir);
  const existingSig = artifactProp(staged, "bundle_sig_json");
  if (typeof existingSig === "string") {
    verifyStagedBundleSignature(staged, stateDir, false);
    writeBundleSigAdapter(`${bundlesDir}/${staged.bundle_sha256}`, existingSig);
    return;
  }
  writeBundleSigAdapter(`${bundlesDir}/${staged.bundle_sha256}`, signStagedBundle(stateDir, staged));
}

export async function loadAndBundleArtifacts(
  stagingDir: string,
  sources: StagedSourceTexts,
  sliceCell?: string,
): Promise<ExtractedBundleArtifacts> {
  const cellFilePaths = Object.values(sources.cellSources).map((s) => s.filePath);
  const resourceFilePaths = Object.values(sources.resourceSources).map((s) => s.filePath);
  const loaded = await loadStagedExportsAdapter(stagingDir, cellFilePaths, resourceFilePaths);
  const firstError = Object.entries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined) throw createCapcliError("E_VERIFY_COMPILE", `${firstError[0]}: ${firstError[1]}`, "cell");
  const loadedCells = parseLoadedCellsCore(loaded.rawCells, stagingDir);
  const loadedResources = parseLoadedResourcesCore(loaded.rawResources, stagingDir);
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? sliceCell : undefined;
  if (slice !== undefined && !Object.hasOwn(loadedCells, slice)) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      createDiagnostic("E_VERIFY_SCOPE", `slice ${slice} not found`, "caller"),
    );
  }
  const bundled = bundleCellWorkersAdapter(stagingDir, entryPathsForCore(loadedCells, slice));
  const sourceTextByPath = new Map<string, string>(Object.values(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
  const { cellModules, registryCells } = buildCellModulesCore(loadedCells, slice, sourceTextByPath, bundled);
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: Object.fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources,
    scenarioFiles: Object.values(sources.scenarioSources).map((s) => s.filePath),
  };
}

export function buildBundleMetadata(
  archive: SourceArchive,
  bundleDir: string,
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact {
  const bundleSha = sha256Hex(buildManifestSeedJsonCore(archive, systemManifest, cells, views, resources, sha256Bytes));
  const registry = emitRegistryJsonCore(bundleSha, systemManifest, cells, views, resources);
  const enc = new TextEncoder();
  const canonicalFiles: Record<string, Uint8Array> = { ...cellJsFiles };
  for (const [viewId, entry] of Object.entries(views)) {
    const canonicalSql = Object.getOwnPropertyDescriptor(entry, "canonical_sql")?.value;
    if (typeof canonicalSql === "string") canonicalFiles[`views/${viewId}.sql`] = enc.encode(canonicalSql);
  }
  return assembleStagedBundleCore(bundleSha, bundleDir, registry, emitContractsDtsCore(registry), canonicalFiles, vaultRefs);
}
