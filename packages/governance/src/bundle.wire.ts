import {
  type BundleTrustDeps,
  assertUnsignedBundleAllowedCore,
  parseRegistryJson,
  signBundleFilesCore,
  verifyBundleFilesCore,
} from "@capcli/engine";
import { DiagCode, fromEntries, objectEntries, objectValues, ownPropValue, utf8Bytes } from "@capcli/protocol";
import {
  type ApplyOptions,
  CapcliDomainError,
  EXIT_CODES,
  type RegistryCellEntry,
  type RegistryViewEntry,
  type ResourceSpec,
  type RuntimeEnv,
  type SourceArchive,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  normalizeArchiveEntries,
} from "@capcli/protocol";
import {
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  signEd25519Sync,
  verifyEd25519Sync,
} from "@capcli/runtime";
import { assertPrivateKeyFileMode, sha256Bytes, sha256Hex, stderrLog } from "@capcli/runtime";
import {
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
import { assembleStagedBundleCore, buildManifestSeedJsonCore, collectVaultRefsCore, emitRegistryJsonCore } from "./bundle-seed.core.js";
import { reproveBundleViewsCore } from "./bundle-views-reprove.core.js";
import { bundleCellWorkersAdapter, loadStagedExportsAdapter } from "./bundler.adapter.js";
import { emitContractsDtsCore } from "./contracts-dts.core.js";
import { buildCellModulesCore, entryPathsForCore, parseLoadedCellsCore, parseLoadedResourcesCore } from "./loaded-cells.core.js";
import { resolveRepoPackagesDirAdapter, stageSourceArchiveAdapter } from "./staging.adapter.js";
import type { ExtractedBundleArtifacts, StagedSourceTexts } from "./verify.types.js";

export function stageArchiveToDir(archive: SourceArchive): string {
  return stageSourceArchiveAdapter(normalizeArchiveEntries(archive.entries), resolveRepoPackagesDirAdapter());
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
    assertKeyMode: (keyPath) => assertPrivateKeyFileMode(keyPath, "bundle signing key"),
    audit: (event, bundleSha256) => stderrLog(event, { bundle_sha256: bundleSha256 }),
    pinnedPublicKey: env.pinnedPublicKey,
    signingKeyPath: env.signingKeyPath,
    allowUnsigned: env.allowUnsigned,
    runtimeEnv: readInstanceEnvAdapter(stateDir ?? null),
  };
};

const artifactProp = (staged: StagedBundleArtifact, key: string): string | Readonly<Record<string, Uint8Array | string>> | null => {
  const value: string | Readonly<Record<string, Uint8Array | string>> | null | undefined = Object.getOwnPropertyDescriptor(
    staged,
    key,
  )?.value;
  return value ?? null;
};

const stagedBundleFiles = (staged: StagedBundleArtifact, preferDirFiles: boolean): Readonly<Record<string, Uint8Array>> => {
  const dirFiles = preferDirFiles ? artifactProp(staged, "bundle_dir_files") : null;
  if (typeof dirFiles === "object" && dirFiles !== null) {
    return fromEntries(
      objectEntries<Uint8Array | string>(dirFiles).filter(
        (entry): entry is readonly [string, Uint8Array] => entry[1] instanceof Uint8Array,
      ),
    );
  }

  const registryText = artifactProp(staged, "bundle_registry_text");
  return {
    "registry.json": utf8Bytes(typeof registryText === "string" ? registryText : canonicalizeJcs(staged.registry)),
    "contracts.d.ts": utf8Bytes(staged.contracts_dts),
    "vault_refs.json": utf8Bytes(canonicalizeJcs(staged.vault_refs)),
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

  const dirFiles = readBundleDirFilesAdapter(dir);
  const vaultRefs = collectVaultRefsCore(parseRegistryJson(registryText).resources);
  const files = {
    "registry.json": utf8Bytes(registryText),
    "contracts.d.ts": utf8Bytes(contractsDts),
    ...(dirFiles["vault_refs.json"] === undefined ? { "vault_refs.json": utf8Bytes(canonicalizeJcs(vaultRefs)) } : {}),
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
  const cellFilePaths = objectValues(sources.cellSources).map((s) => s.filePath);
  const resourceFilePaths = objectValues(sources.resourceSources).map((s) => s.filePath);
  const loaded = await loadStagedExportsAdapter(stagingDir, cellFilePaths, resourceFilePaths);
  const firstError = objectEntries(loaded.errors).sort(([a], [b]) => cmpLex(a, b))[0];
  if (firstError !== undefined)
    throw createCapcliError({ code: DiagCode.E_VERIFY_COMPILE, remedy: `${firstError[0]}: ${firstError[1]}`, culprit: "cell" });
  const loadedCells = parseLoadedCellsCore(loaded.rawCells, stagingDir);
  const loadedResources = parseLoadedResourcesCore(loaded.rawResources, stagingDir);
  const slice = sliceCell !== undefined && sliceCell.length > 0 ? sliceCell : undefined;
  if (slice !== undefined && !Object.hasOwn(loadedCells, slice)) {
    throw new CapcliDomainError(
      "VerifySliceError",
      EXIT_CODES.ERROR,
      createDiagnostic({ code: DiagCode.E_VERIFY_SCOPE, remedy: `slice ${slice} not found`, culprit: "caller" }),
    );
  }
  const bundled = bundleCellWorkersAdapter(stagingDir, entryPathsForCore(loadedCells, slice));
  const sourceTextByPath = new Map<string, string>(objectValues(sources.cellSources).map((s) => [s.filePath, s.sourceText]));
  const { cellModules, registryCells } = buildCellModulesCore(loadedCells, slice, sourceTextByPath, bundled);
  return {
    systemManifest: sources.systemManifest,
    libFileLocs: sources.libFileLocs,
    cellModules,
    registryCells,
    views: fromEntries(sources.views.map((v) => [v.id, v])),
    resources: loadedResources,
    scenarioFiles: objectValues(sources.scenarioSources).map((s) => s.filePath),
  };
}

export interface BundleMetadataInput {
  readonly archive: SourceArchive;
  readonly bundleDir: string;
  readonly systemManifest: SystemManifest;
  readonly cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, RegistryViewEntry>>;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly vaultRefs: readonly VaultRef[];
}

export function buildBundleMetadata(input: BundleMetadataInput): StagedBundleArtifact {
  const { archive, bundleDir, systemManifest, cells, views, resources, cellJsFiles, vaultRefs } = input;
  const bundleSha = sha256Hex(buildManifestSeedJsonCore({ archive, systemManifest, cells, views, resources, sha256Bytes }));
  const registry = emitRegistryJsonCore(bundleSha, systemManifest, cells, views, resources);

  const canonicalFiles: Record<string, Uint8Array> = { ...cellJsFiles };
  for (const [viewId, entry] of objectEntries(views)) {
    const canonicalSql = ownPropValue(entry, "canonical_sql");
    if (typeof canonicalSql === "string") canonicalFiles[`views/${viewId}.sql`] = utf8Bytes(canonicalSql);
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

export function verifyReproveAndSignBundle(bundle: StagedBundleArtifact, options: ApplyOptions, env: RuntimeEnv): void {
  const sigProp = ownPropValue(bundle, "bundle_sig_json");
  const signed = typeof sigProp === "string" || readBundleSigTextAdapter(bundle.bundle_dir) !== null;
  if (signed) verifyStagedBundleSignature(bundle, options.stateDir);
  if (reproveBundleViewsCore(bundle) && signed) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "signed bundle view SQL is not in canonical proven form",
      culprit: "engine",
    });
  }
  if (!signed) {
    assertUnsignedBundleAllowedCore(env, env === "prod" ? false : readBundleTrustEnvAdapter().allowUnsigned, "apply");
    signStagedBundle(options.stateDir, bundle);
  }
}

export const bundleArtifactsWithSig = (bundle: StagedBundleArtifact): Readonly<Record<string, Uint8Array>> => {
  const sigText = ownPropValue(bundle, "bundle_sig_json");
  const registryText = ownPropValue(bundle, "bundle_registry_text");
  const dirFiles = ownPropValue(bundle, "bundle_dir_files");
  const dirFile = (name: string): Uint8Array | undefined => {
    const value = typeof dirFiles === "object" && dirFiles !== null ? ownPropValue(dirFiles, name) : undefined;
    return value instanceof Uint8Array ? value : undefined;
  };
  return {
    ...bundle.cell_js_files,
    "registry.json":
      dirFile("registry.json") ?? utf8Bytes(typeof registryText === "string" ? registryText : canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": dirFile("contracts.dts") ?? utf8Bytes(bundle.contracts_dts),
    "vault_refs.json": dirFile("vault_refs.json") ?? utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
    ...(typeof sigText === "string" ? { "bundle.sig.json": utf8Bytes(sigText) } : {}),
  };
};
