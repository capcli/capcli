import { type MirrorHead, UnimplementedError } from "@capcli/protocol";

export function buildMirrorHeadKeyCore(_prefix: string): string {
  throw new UnimplementedError("mirror.headKey");
}

export function buildMirrorBaseKeyCore(_prefix: string, _gen: number): string {
  throw new UnimplementedError("mirror.baseKey");
}

export function buildMirrorWalChunkKeyCore(_prefix: string, _gen: number, _seq: number): string {
  throw new UnimplementedError("mirror.walChunkKey");
}

export function buildMirrorWalPrefixCore(_prefix: string, _gen: number): string {
  throw new UnimplementedError("mirror.walPrefix");
}

export function buildMirrorArchiveKeyCore(_prefix: string, _filename: string): string {
  throw new UnimplementedError("mirror.archiveKey");
}

export function signS3RequestCore(
  _method: string,
  _urlStr: string,
  _headers: Readonly<Record<string, string>>,
  _payloadSha256: string,
): Readonly<Record<string, string>> {
  throw new UnimplementedError("mirror.signS3");
}

export function encodeMirrorHeadCore(_head: MirrorHead): Uint8Array {
  throw new UnimplementedError("mirror.encodeHead");
}

export function buildMirrorIfNoneMatchHeadersCore(): Readonly<Record<string, string>> {
  throw new UnimplementedError("mirror.ifNoneMatchHeaders");
}

export function buildMirrorIfMatchHeadersCore(_etag: string): Readonly<Record<string, string>> {
  throw new UnimplementedError("mirror.ifMatchHeaders");
}

export function assertMirrorIdentityCore(_dbInstanceId: string, _expectedInstanceId: string): void {
  throw new UnimplementedError("mirror.assertIdentity");
}

export function decodeMirrorHeadCore(_bytes: Uint8Array): MirrorHead {
  throw new UnimplementedError("mirror.decodeHead");
}
