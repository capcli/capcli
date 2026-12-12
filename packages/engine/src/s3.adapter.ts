import { UnimplementedError } from "@capcli/protocol";
import type { S3GetObjectResult } from "./store.types";

export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
  throw new UnimplementedError("s3.putObject");
}

export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<S3GetObjectResult | null> {
  throw new UnimplementedError("s3.getObject");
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
