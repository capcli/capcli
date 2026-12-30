import {
  DiagCode,
  SHA256_HEX_RE,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  decodeFail,
  decodeStruct,
  isPortableRelativePathCore,
  objectEntries,
  parseJcs,
  pathFoldKeyCore,
} from "@capcli/protocol";

export const BUNDLE_SIG_FILENAME = "bundle.sig.json";

export interface BundleManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BundleManifestV2 {
  readonly version: 2;
  readonly bundle_sha256: string;
  readonly registry_sha256: string;
  readonly contracts_sha256: string;
  readonly files: readonly BundleManifestFile[];
}

export interface BundleSigFile {
  readonly version: 2;
  readonly manifest: BundleManifestV2;
  readonly signature: string;
  readonly public_key: string;
}

export interface BundleFilesInput {
  readonly bundleSha256: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const REQUIRED_SIGNED_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json"];

const parseManifestEntry = (raw: unknown): BundleManifestFile => {
  const entry = decodeStruct(
    raw,
    {
      path: { kind: "string", non_empty: true },
      sha256: { kind: "string", non_empty: true },
      size: { kind: "int", min: 0 },
    },
    {
      label: "bundle.sig.json manifest file entry",
      fail: bundleSigFail,
    },
  );
  if (!SHA256_HEX_RE.test(entry.sha256))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle signature: manifest file ${entry.path} sha256 invalid`,
      culprit: "caller",
    });
  if (
    entry.path.startsWith("/") ||
    entry.path.split("/").includes("..") ||
    entry.path.includes("\\") ||
    entry.path === BUNDLE_SIG_FILENAME ||
    !isPortableRelativePathCore(entry.path)
  ) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle signature: manifest file path invalid: ${entry.path}`,
      culprit: "caller",
    });
  }
  return entry;
};

const bundleSigFail = decodeFail(DiagCode.E_CONTRACT_VIOLATION, "caller", "bundle signature: ");

const assertBundleVersion2 = (version: number, remedy: string): void => {
  if (version !== 2) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });
};

const parseManifest = (raw: unknown): BundleManifestV2 => {
  const obj = decodeStruct(
    raw,
    {
      version: { kind: "int" },
      bundle_sha256: { kind: "string", non_empty: true },
      registry_sha256: { kind: "string", non_empty: true },
      contracts_sha256: { kind: "string", non_empty: true },
      files: { kind: "array", items: { kind: "custom", decode: (value) => parseManifestEntry(value) } },
    },
    {
      label: "bundle.sig.json manifest",
      fail: bundleSigFail,
    },
  );
  assertBundleVersion2(obj.version, "bundle signature: manifest version must be 2");
  for (const [label, sha] of [
    ["bundle_sha256", obj.bundle_sha256],
    ["registry_sha256", obj.registry_sha256],
    ["contracts_sha256", obj.contracts_sha256],
  ] as const) {
    if (!SHA256_HEX_RE.test(sha))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle signature: manifest ${label} invalid`,
        culprit: "caller",
      });
  }
  const paths = obj.files.map((f) => f.path);
  if (new Set(paths.map(pathFoldKeyCore)).size !== paths.length)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: manifest files contain duplicate paths",
      culprit: "caller",
    });
  const sorted = [...paths].sort(cmpLex);
  if (paths.some((path, i) => path !== sorted[i]))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: manifest files must be sorted by path",
      culprit: "caller",
    });
  return { ...obj, version: 2 };
};

export function parseBundleSigFileCore(text: string): BundleSigFile {
  let raw: unknown;
  try {
    raw = parseJcs(text);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle.sig.json is not valid JSON",
      culprit: "caller",
    });
  }
  const obj = decodeStruct(
    raw,
    {
      version: { kind: "int" },
      manifest: { kind: "custom", decode: (value) => parseManifest(value) },
      signature: { kind: "string", non_empty: true },
      public_key: { kind: "string", non_empty: true },
    },
    {
      label: "bundle.sig.json",
      fail: bundleSigFail,
    },
  );
  assertBundleVersion2(obj.version, "bundle signature: bundle.sig.json version must be 2; unsigned or v1 bundles are rejected");
  if (!BASE64_RE.test(obj.signature) || !BASE64_RE.test(obj.public_key))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: signature/public_key must be base64",
      culprit: "caller",
    });
  return { ...obj, version: 2 };
}

const normalizeManifestPath = (path: string): string => path.replaceAll("\\", "/");

export function buildBundleManifestCore(
  bundleSha256: string,
  registryBytes: Uint8Array,
  contractsBytes: Uint8Array,
  files: Readonly<Record<string, Uint8Array>>,
  sha256Bytes: (bytes: Uint8Array) => string,
): BundleManifestV2 {
  const entries = objectEntries(files)
    .map(([path, bytes]): readonly [string, Uint8Array] => [normalizeManifestPath(path), bytes])
    .filter(([path]) => path !== BUNDLE_SIG_FILENAME)
    .map(([path, bytes]): BundleManifestFile => ({ path, sha256: sha256Bytes(bytes), size: bytes.byteLength }))
    .sort((a, b) => cmpLex(a.path, b.path));
  const folded = new Set<string>();
  for (const entry of entries) {
    if (!isPortableRelativePathCore(entry.path) || folded.has(pathFoldKeyCore(entry.path))) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle signature: manifest file path is not portable across filesystems: ${entry.path}`,
        culprit: "caller",
      });
    }
    folded.add(pathFoldKeyCore(entry.path));
  }
  return {
    version: 2,
    bundle_sha256: bundleSha256,
    registry_sha256: sha256Bytes(registryBytes),
    contracts_sha256: sha256Bytes(contractsBytes),
    files: entries,
  };
}

const normalizedManifestFiles = (manifest: BundleManifestV2): readonly BundleManifestFile[] => {
  const files = manifest.files.map((f): BundleManifestFile => ({ ...f, path: normalizeManifestPath(f.path) }));
  const folded = new Set<string>();
  for (const file of files) {
    if (folded.has(pathFoldKeyCore(file.path)))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle signature: duplicate manifest file path: ${file.path}`,
        culprit: "engine",
      });
    folded.add(pathFoldKeyCore(file.path));
  }
  return files;
};

export function assertBundleManifestMatchesCore(expected: BundleManifestV2, actual: BundleManifestV2): void {
  const expectedFiles = normalizedManifestFiles(expected);
  const actualFiles = normalizedManifestFiles(actual);
  for (const required of REQUIRED_SIGNED_FILES) {
    if (!expectedFiles.some((f) => f.path === required))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle signature: signed file missing from manifest: ${required}`,
        culprit: "engine",
      });
  }
  if (canonicalizeJcs({ ...expected, files: expectedFiles }) === canonicalizeJcs({ ...actual, files: actualFiles })) return;
  if (expected.bundle_sha256 !== actual.bundle_sha256)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: bundle_sha256 mismatch", culprit: "engine" });
  if (expected.registry_sha256 !== actual.registry_sha256)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: registry.json hash mismatch", culprit: "engine" });
  if (expected.contracts_sha256 !== actual.contracts_sha256)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: contracts.d.ts hash mismatch", culprit: "engine" });
  const actualByPath = new Map(actualFiles.map((f) => [f.path, f]));
  for (const file of expectedFiles) {
    const hit = actualByPath.get(file.path);
    if (hit === undefined)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle signature: signed file missing from bundle: ${file.path}`,
        culprit: "engine",
      });
    if (hit.sha256 !== file.sha256 || hit.size !== file.size)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle signature: signed file content mismatch: ${file.path}`,
        culprit: "engine",
      });
  }
  const expectedPaths = new Set(expectedFiles.map((f) => f.path));
  for (const file of actualFiles) {
    if (!expectedPaths.has(file.path))
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `bundle signature: unsigned extra file in bundle: ${file.path}`,
        culprit: "engine",
      });
  }
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: manifest mismatch", culprit: "engine" });
}

export function buildBundleManifestFromFilesCore(input: BundleFilesInput, sha256Bytes: (bytes: Uint8Array) => string): BundleManifestV2 {
  const registry = input.files["registry.json"];
  const contracts = input.files["contracts.d.ts"];
  if (registry === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle missing registry.json",
      culprit: "caller",
    });
  if (contracts === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle missing contracts.d.ts",
      culprit: "caller",
    });
  if (input.files["vault_refs.json"] === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle missing vault_refs.json",
      culprit: "caller",
    });
  return buildBundleManifestCore(input.bundleSha256, registry, contracts, input.files, sha256Bytes);
}
