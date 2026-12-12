import { UnimplementedError } from "@capcli/protocol";
import type { MirrorHead } from "./driver.types";

export function buildMirrorHeadKeyCore(_prefix: string): string {
  throw new UnimplementedError("mirror.headKey");
}

export function buildMirrorBaseKeyCore(_prefix: string, _gen: number): string {
  throw new UnimplementedError("mirror.baseKey");
}

export function buildMirrorWalChunkKeyCore(_prefix: string, _gen: number, _seq: number): string {
  throw new UnimplementedError("mirror.walChunkKey");
}

export function signS3RequestCore(
  _method: string,
  _urlStr: string,
  _headers: Readonly<Record<string, string>>,
  _payloadSha256: string,
): Readonly<Record<string, string>> {
  throw new UnimplementedError("mirror.signS3");
}

export function decodeMirrorHeadCore(_bytes: Uint8Array): MirrorHead {
  throw new UnimplementedError("mirror.decodeHead");
}
