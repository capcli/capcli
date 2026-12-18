import {
  DEFAULT_SYSTEM_BLOBS,
  type JcsValue,
  type SourceArchive,
  type SourceArchiveEntry,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";

export function normalizeWorktreeArchiveCore(_entries: readonly SourceArchiveEntry[], _sliceCell?: string): SourceArchive {
  throw new UnimplementedError("archive.normalizeWorktree");
}

export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  throw new UnimplementedError("archive.validateBundleExport");
}

export function encodeBase64Core(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

export function decodeBase64Core(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
  }
  if (Array.isArray(value)) return value.map((item) => assertResolvedPayloadCore(item));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertResolvedPayloadCore(v)]));
  }
  return value;
}

export function parseSystemBlobPolicyCore(manifestJson: string | null): {
  readonly maxUploadBytes: number;
  readonly allowedMime: readonly string[];
  readonly strictBlobIsolation: boolean;
} {
  if (manifestJson === null) {
    return {
      maxUploadBytes: DEFAULT_SYSTEM_BLOBS.max_upload_bytes,
      allowedMime: DEFAULT_SYSTEM_BLOBS.allowed_mime,
      strictBlobIsolation: DEFAULT_SYSTEM_BLOBS.strict_blob_isolation,
    };
  }
  throw new UnimplementedError("scaffold.parseSystemBlobPolicy");
}
