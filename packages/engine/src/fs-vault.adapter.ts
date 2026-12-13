import { UnimplementedError, type VaultRef } from "@capcli/contracts";

export function nowMsAdapter(): number {
  return Date.now();
}

export function newEngineUuidAdapter(): string {
  return crypto.randomUUID();
}

export function readFreeDiskPctAdapter(_path: string): number {
  throw new UnimplementedError("fs.readFreeDiskPct");
}

export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
  throw new UnimplementedError("vault.resolveSecrets");
}

export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
  throw new UnimplementedError("fs.extractBundleZst");
}

export function compressFileZstAdapter(_filePath: string): Uint8Array {
  throw new UnimplementedError("fs.compressZst");
}

export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
  throw new UnimplementedError("fs.decompressZst");
}

export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  throw new UnimplementedError("fs.compressMapZst");
}

export function sha256BytesAdapter(_bytes: Uint8Array): string {
  throw new UnimplementedError("fs.sha256Bytes");
}

export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
  throw new UnimplementedError("fs.readWalDelta");
}

export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
  throw new UnimplementedError("fs.applyWalChunk");
}

export function utf8ByteLengthAdapter(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
