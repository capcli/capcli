import { UnimplementedError } from "@capcli/protocol";

export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
  throw new UnimplementedError("s3.putObject");
}

export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<Uint8Array | null> {
  throw new UnimplementedError("s3.getObject");
}

export function compressFileZstAdapter(_filePath: string): Uint8Array {
  throw new UnimplementedError("s3.compressZst");
}

export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
  throw new UnimplementedError("s3.decompressZst");
}
