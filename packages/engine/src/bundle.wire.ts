import {
  ARCHIVE_LIMITS,
  DiagCode,
  SHA256_HEX_RE,
  assertSafeRelativePath,
  canonicalizeJcs,
  cmpLex,
  concatBytes,
  createCapcliError,
  decodeFail,
  decodeStruct,
  decodeUtf8,
  failCore,
  isPortableRelativePathCore,
  objectEntries,
  parseJcs,
  pathFoldKeyCore,
  readU32BeCore,
  rethrowDomainOrError,
  sortRecordEntries,
  utf8Bytes,
  writeU32BeCore,
} from "@capcli/protocol";
import { joinPath, resolvePath, zstdCompressBytes, zstdDecompressBytesCapped } from "@capcli/runtime";

const BUNDLE_MAGIC = utf8Bytes("CAPBNDL");
const BUNDLE_VERSION = 2;
const MAX_ENTRY_NAME_BYTES = 1_024;
const MAX_ENTRY_BYTES = 33_554_432;
const MAX_TOTAL_BYTES = 67_108_864;
const MAX_DECOMPRESSED_BYTES = MAX_TOTAL_BYTES + ARCHIVE_LIMITS.MAX_FILES * (MAX_ENTRY_NAME_BYTES + 8) + 64;
const MAX_COMPRESSED_BYTES = MAX_DECOMPRESSED_BYTES + 1_048_576;

type BundleArchiveFormat = "v2";

interface UnpackedBundleFile {
  readonly entryPath: string;
  readonly filePath: string;
  readonly bytes: Uint8Array;
}

interface UnpackedBundle {
  readonly root: string;
  readonly files: readonly UnpackedBundleFile[];
  readonly format: BundleArchiveFormat;
}

const assertArchiveFileCount = (count: number): void => {
  if (count > ARCHIVE_LIMITS.MAX_FILES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `bundle archive exceeds ${ARCHIVE_LIMITS.MAX_FILES} entries`, "engine", {
      measured: count,
      ceiling: ARCHIVE_LIMITS.MAX_FILES,
    });
};

const assertEntryCaps = (nameBytes: number, bodyBytes: number, totalBytes: number): void => {
  if (nameBytes === 0 || nameBytes > MAX_ENTRY_NAME_BYTES) {
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle archive entry name size out of bounds", "engine");
  }
  if (bodyBytes > MAX_ENTRY_BYTES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `bundle archive entry exceeds ${MAX_ENTRY_BYTES} bytes`, "engine", {
      measured: bodyBytes,
      ceiling: MAX_ENTRY_BYTES,
    });
  if (totalBytes > MAX_TOTAL_BYTES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `bundle archive exceeds ${MAX_TOTAL_BYTES} bytes`, "engine", {
      measured: totalBytes,
      ceiling: MAX_TOTAL_BYTES,
    });
};

export function compressBundleCells(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const names = sortRecordEntries(files).map(([name]) => name);
  assertArchiveFileCount(names.length);

  const chunks: Uint8Array[] = [BUNDLE_MAGIC, new Uint8Array([BUNDLE_VERSION]), writeU32BeCore(names.length)];
  const folded = new Set<string>();
  let totalBytes = 0;
  for (const name of names) {
    const safeName = assertSafeRelativePath(name);
    if (!isPortableRelativePathCore(safeName) || folded.has(pathFoldKeyCore(safeName))) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle archive entry path is not portable across filesystems: ${safeName}`, "caller");
    }
    folded.add(pathFoldKeyCore(safeName));
    const nameBytes = utf8Bytes(safeName);
    const body = files[name] ?? new Uint8Array();
    totalBytes += body.byteLength;
    assertEntryCaps(nameBytes.byteLength, body.byteLength, totalBytes);
    chunks.push(writeU32BeCore(nameBytes.byteLength), nameBytes, writeU32BeCore(body.byteLength), body);
  }
  return zstdCompressBytes(concatBytes(chunks));
}

interface ZstdFrameHeader {
  readonly singleSegment: boolean;
  readonly dictIdBytes: number;
  readonly fcsBytes: number;
  readonly fcsOffset: number;
  readonly headerBytes: number;
}

const zstdFrameHeader = (descriptor: number): ZstdFrameHeader => {
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictIdBytes = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
  const fcsBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6] ?? 0;
  const fcsOffset = 5 + (singleSegment ? 0 : 1) + dictIdBytes;
  return { singleSegment, dictIdBytes, fcsBytes, fcsOffset, headerBytes: fcsOffset + fcsBytes };
};
const zstdBlocksEnd = (bytes: Uint8Array, startOff: number): number => {
  let off = startOff;
  for (;;) {
    if (off + 3 > bytes.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "trailing garbage after zstd frame", "engine");
    const header = (bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16);
    off += 3;
    const blockType = (header >> 1) & 0x03;
    if (blockType === 3) failCore(DiagCode.E_SCHEMA_DRIFT, "trailing garbage after zstd frame", "engine");
    off += blockType === 1 ? 1 : header >> 3;
    if (off > bytes.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "trailing garbage after zstd frame", "engine");
    if ((header & 1) === 1) return off;
  }
};
const assertSingleZstdFrame = (bytes: Uint8Array): void => {
  if (bytes.byteLength < 6 || bytes[0] !== 0x28 || bytes[1] !== 0xb5 || bytes[2] !== 0x2f || bytes[3] !== 0xfd)
    failCore(DiagCode.E_SCHEMA_DRIFT, "trailing garbage after zstd frame", "engine");
  const descriptor = bytes[4] ?? 0;
  let off = zstdBlocksEnd(bytes, zstdFrameHeader(descriptor).headerBytes);
  if ((descriptor & 0x04) !== 0) off += 4;
  if (off !== bytes.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "trailing garbage after zstd frame", "engine");
};

const declaredZstdContentSize = (bytes: Uint8Array): number | null => {
  const { fcsBytes, fcsOffset: off } = zstdFrameHeader(bytes[4] ?? 0);
  if (fcsBytes === 0) return null;
  if (off + fcsBytes > bytes.byteLength) return null;
  let value = 0n;
  for (let i = fcsBytes - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[off + i] ?? 0);
  if (fcsBytes === 2) value += 256n;
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
};

const readEntryU32 = (raw: Uint8Array, off: number): number => {
  if (off + 4 > raw.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "truncated bundle archive", "engine");
  return readU32BeCore(raw, off);
};

const parseEntries = (raw: Uint8Array, startOff: number, expectedCount: number, root: string): readonly UnpackedBundleFile[] => {
  const files: UnpackedBundleFile[] = [];
  const seen = new Set<string>();
  let off = startOff;
  let totalBytes = 0;
  let previousName = "";
  while (off < raw.byteLength) {
    assertArchiveFileCount(files.length + 1);
    const nameLen = readEntryU32(raw, off);
    off += 4;
    if (off + nameLen > raw.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt archive entry name", "engine");
    const safeName = assertSafeRelativePath(decodeUtf8(raw.subarray(off, off + nameLen)));
    if (!isPortableRelativePathCore(safeName)) {
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle archive entry path is not portable across filesystems: ${safeName}`, "engine");
    }
    off += nameLen;
    const bodyLen = readEntryU32(raw, off);
    off += 4;
    if (off + bodyLen > raw.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt archive entry body", "engine");
    totalBytes += bodyLen;
    assertEntryCaps(nameLen, bodyLen, totalBytes);
    if (seen.has(pathFoldKeyCore(safeName))) failCore(DiagCode.E_SCHEMA_DRIFT, `duplicate bundle archive entry ${safeName}`, "engine");
    if (previousName.length > 0 && safeName <= previousName) {
      failCore(DiagCode.E_SCHEMA_DRIFT, "bundle archive entries are not sorted", "engine");
    }
    seen.add(pathFoldKeyCore(safeName));
    previousName = safeName;
    files.push({ entryPath: safeName, filePath: joinPath(root, ...safeName.split("/")), bytes: raw.slice(off, off + bodyLen) });
    off += bodyLen;
  }
  if (files.length !== expectedCount) {
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle archive entry count mismatch or trailing garbage", "engine");
  }
  return files;
};

export function unpackBundleZst(artifactsZst: Uint8Array, destDir: string): UnpackedBundle {
  if (artifactsZst.byteLength > MAX_COMPRESSED_BYTES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `compressed bundle archive exceeds ${MAX_COMPRESSED_BYTES} bytes`, "engine", {
      measured: artifactsZst.byteLength,
      ceiling: MAX_COMPRESSED_BYTES,
    });
  assertSingleZstdFrame(artifactsZst);
  const declared = declaredZstdContentSize(artifactsZst);
  if (declared !== null && declared > MAX_DECOMPRESSED_BYTES)
    failCore(DiagCode.E_EGRESS_OVERFLOW, `decompressed bundle archive exceeds ${MAX_DECOMPRESSED_BYTES} bytes`, "engine", {
      measured: declared,
      ceiling: MAX_DECOMPRESSED_BYTES,
    });
  let raw: Uint8Array;
  try {
    raw = zstdDecompressBytesCapped(artifactsZst, MAX_DECOMPRESSED_BYTES);
  } catch (err) {
    rethrowDomainOrError(
      err,
      createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt bundle archive compression", culprit: "engine" }),
    );
  }
  const root = resolvePath(destDir);
  const isV2 = raw.byteLength >= BUNDLE_MAGIC.byteLength + 1 && BUNDLE_MAGIC.every((byte, i) => raw[i] === byte);
  if (!isV2) failCore(DiagCode.E_SCHEMA_DRIFT, "unsupported bundle archive format; expected CAPBNDL v2", "engine");
  if (raw[BUNDLE_MAGIC.byteLength] !== BUNDLE_VERSION) {
    failCore(DiagCode.E_SCHEMA_DRIFT, `unsupported bundle archive version ${raw[BUNDLE_MAGIC.byteLength] ?? -1}`, "engine");
  }
  if (BUNDLE_MAGIC.byteLength + 5 > raw.byteLength) failCore(DiagCode.E_SCHEMA_DRIFT, "truncated bundle archive", "engine");
  const count = readU32BeCore(raw, BUNDLE_MAGIC.byteLength + 1);
  assertArchiveFileCount(count);
  const files = parseEntries(raw, BUNDLE_MAGIC.byteLength + 5, count, root);
  return { root, files, format: "v2" };
}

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
  readonly bundle_sha256: string;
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
    failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: manifest file ${entry.path} sha256 invalid`, "caller");
  if (
    entry.path.startsWith("/") ||
    entry.path.split("/").includes("..") ||
    entry.path.includes("\\") ||
    entry.path === BUNDLE_SIG_FILENAME ||
    !isPortableRelativePathCore(entry.path)
  ) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: manifest file path invalid: ${entry.path}`, "caller");
  }
  return entry;
};

const bundleSigFail = decodeFail(DiagCode.E_CONTRACT_VIOLATION, "caller", "bundle signature: ");

const assertBundleVersion2 = (version: number, remedy: string): void => {
  if (version !== 2) failCore(DiagCode.E_CONTRACT_VIOLATION, remedy, "caller");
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
    if (!SHA256_HEX_RE.test(sha)) failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: manifest ${label} invalid`, "caller");
  }
  const paths = obj.files.map((f) => f.path);
  if (new Set(paths.map(pathFoldKeyCore)).size !== paths.length)
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: manifest files contain duplicate paths", "caller");
  const sorted = [...paths].sort(cmpLex);
  if (paths.some((path, i) => path !== sorted[i]))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: manifest files must be sorted by path", "caller");
  return { ...obj, version: 2 };
};

export function parseBundleSigFileCore(text: string): BundleSigFile {
  let raw: unknown;
  try {
    raw = parseJcs(text);
  } catch {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: bundle.sig.json is not valid JSON", "caller");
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
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: signature/public_key must be base64", "caller");
  return { ...obj, version: 2 };
}

const normalizeManifestPath = (path: string): string => path.replaceAll("\\", "/");

export function buildBundleManifestCore(
  bundle_sha256: string,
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
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `bundle signature: manifest file path is not portable across filesystems: ${entry.path}`,
        "caller",
      );
    }
    folded.add(pathFoldKeyCore(entry.path));
  }
  return {
    version: 2,
    bundle_sha256: bundle_sha256,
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
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle signature: duplicate manifest file path: ${file.path}`, "engine");
    folded.add(pathFoldKeyCore(file.path));
  }
  return files;
};

export function assertBundleManifestMatchesCore(expected: BundleManifestV2, actual: BundleManifestV2): void {
  const expectedFiles = normalizedManifestFiles(expected);
  const actualFiles = normalizedManifestFiles(actual);
  for (const required of REQUIRED_SIGNED_FILES) {
    if (!expectedFiles.some((f) => f.path === required))
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle signature: signed file missing from manifest: ${required}`, "engine");
  }
  if (canonicalizeJcs({ ...expected, files: expectedFiles }) === canonicalizeJcs({ ...actual, files: actualFiles })) return;
  if (expected.bundle_sha256 !== actual.bundle_sha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: bundle_sha256 mismatch", "engine");
  if (expected.registry_sha256 !== actual.registry_sha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: registry.json hash mismatch", "engine");
  if (expected.contracts_sha256 !== actual.contracts_sha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: contracts.d.ts hash mismatch", "engine");
  const actualByPath = new Map(actualFiles.map((f) => [f.path, f]));
  for (const file of expectedFiles) {
    const hit = actualByPath.get(file.path);
    if (hit === undefined) failCore(DiagCode.E_SCHEMA_DRIFT, `bundle signature: signed file missing from bundle: ${file.path}`, "engine");
    if (hit.sha256 !== file.sha256 || hit.size !== file.size)
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle signature: signed file content mismatch: ${file.path}`, "engine");
  }
  const expectedPaths = new Set(expectedFiles.map((f) => f.path));
  for (const file of actualFiles) {
    if (!expectedPaths.has(file.path))
      failCore(DiagCode.E_SCHEMA_DRIFT, `bundle signature: unsigned extra file in bundle: ${file.path}`, "engine");
  }
  failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: manifest mismatch", "engine");
}

export function buildBundleManifestFromFilesCore(input: BundleFilesInput, sha256Bytes: (bytes: Uint8Array) => string): BundleManifestV2 {
  const registry = input.files["registry.json"];
  const contracts = input.files["contracts.d.ts"];
  if (registry === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: bundle missing registry.json", "caller");
  if (contracts === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: bundle missing contracts.d.ts", "caller");
  if (input.files["vault_refs.json"] === undefined)
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: bundle missing vault_refs.json", "caller");
  return buildBundleManifestCore(input.bundle_sha256, registry, contracts, input.files, sha256Bytes);
}
