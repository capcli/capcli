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

export function assertSafeRelativePathCore(rawPath: string): string {
  if (rawPath.includes("\0") || rawPath.includes("\\") || rawPath.startsWith("/")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe relative path ${rawPath}`, "caller");
  }
  const clean = rawPath.replace(/^\.\//, "");
  if (clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid relative path ${rawPath}`, "caller");
  }
  return clean;
}

export function mapBlobRefsCore(value: JcsValue, resolve: (blobPath: string) => JcsValue): JcsValue {
  if (typeof value === "string" && value.startsWith("@blob:")) return resolve(value.slice(6));
  if (Array.isArray(value)) return value.map((item) => mapBlobRefsCore(item, resolve));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapBlobRefsCore(v, resolve)]));
  }
  return value;
}

export function assertResolvedPayloadCore(value: JcsValue): JcsValue {
  return mapBlobRefsCore(value, () => {
    throw createCapcliError("E_CONTRACT_VIOLATION", "unresolved @blob: reference in remote payload", "caller");
  });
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
