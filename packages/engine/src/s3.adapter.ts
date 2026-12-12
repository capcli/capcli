import { UnimplementedError } from "@capcli/protocol";
import type { S3GetObjectResult } from "./driver.types";

export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
  throw new UnimplementedError("s3.putObject");
}

export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<S3GetObjectResult | null> {
  throw new UnimplementedError("s3.getObject");
}

export function s3ListKeysAdapter(_prefixUrl: string, _headers: Readonly<Record<string, string>>): Promise<readonly string[]> {
  throw new UnimplementedError("s3.listKeys");
}

export function compressFileZstAdapter(_filePath: string): Uint8Array {
  throw new UnimplementedError("s3.compressZst");
}

export function sha256BytesAdapter(_bytes: Uint8Array): string {
  throw new UnimplementedError("s3.sha256Bytes");
}

export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
  throw new UnimplementedError("s3.readWalDelta");
}

export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
  throw new UnimplementedError("s3.applyWalChunk");
}

export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
  throw new UnimplementedError("s3.decompressZst");
}

export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
  throw new UnimplementedError("s3.compressMapZst");
}

export function computeSha256HexAdapter(_bytes: Uint8Array): string {
  throw new UnimplementedError("s3.computeSha256Hex");
}
