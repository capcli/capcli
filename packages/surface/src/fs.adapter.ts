import { type SourceArchiveEntry, type StagedBundleArtifact, UnimplementedError } from "@capcli/protocol";

export function encodeUtf8Adapter(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function decodeUtf8Adapter(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function encodeBase64Adapter(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(bin);
}

export function decodeBase64Adapter(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function fileExistsAdapter(_filePath: string): boolean {
  throw new UnimplementedError("fs.fileExists");
}

export function walkWorktreeSafeAdapter(_worktreeDir: string, _sliceCell?: string): readonly SourceArchiveEntry[] {
  throw new UnimplementedError("fs.walkWorktree");
}

export function readPayloadFileSafeAdapter(_rawPath: string, _worktreeDir: string): string {
  throw new UnimplementedError("fs.readPayloadFile");
}

export function writeBundleFilesAdapter(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  throw new UnimplementedError("fs.writeBundleFiles");
}

export function writeBinaryFileAdapter(_outPath: string, _bytes: Uint8Array): void {
  throw new UnimplementedError("fs.writeBinaryFile");
}

export function readOptionalTextFileAdapter(_filePath: string): string | null {
  throw new UnimplementedError("fs.readOptionalText");
}

export function writeTextFileAdapter(_filePath: string, _content: string): void {
  throw new UnimplementedError("fs.writeText");
}

export function readFileBytesAdapter(_filePath: string): Uint8Array {
  throw new UnimplementedError("fs.readFileBytes");
}

export function materializeEmbeddedSdkAdapter(_publicDir: string): void {
  throw new UnimplementedError("fs.materializeSdk");
}

export function readWorktreeBlobSafeAdapter(_rawPath: string, _worktreeDir: string): Uint8Array {
  throw new UnimplementedError("fs.readWorktreeBlob");
}

export function readLatestBundleDirAdapter(_bundlesDir: string): string | null {
  throw new UnimplementedError("fs.readLatestBundleDir");
}

export function readExportedBundleDirAdapter(_bundleDir: string): StagedBundleArtifact {
  throw new UnimplementedError("fs.readExportedBundleDir");
}
