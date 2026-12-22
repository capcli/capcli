import { hmacSha256BytesAdapter, sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter.js";
import type { S3AdapterDeps, S3GetObjectResult } from "./engine-registry.types.js";
import { pinnedHttpRequestAdapter } from "./http-egress.adapter.js";
import { assertSafeIpLiteralCore } from "./io.core.js";
import { nowMsAdapter } from "./runtime.adapter.js";
import { signS3RequestCore } from "./s3-sigv4.core.js";
import { type S3TransportFn, s3DeleteObjectAdapter, s3GetObjectAdapter, s3ListKeysAdapter, s3PutObjectAdapter } from "./s3.adapter.js";
import { readCappedStreamAdapter } from "./stream.adapter.js";

const S3_CRYPTO = { sha256Hex: sha256HexAdapter, hmacSha256Bytes: hmacSha256BytesAdapter };
const S3_DEPS: S3AdapterDeps = {
  signRequest: (method, urlStr, headers, payloadSha256, creds) =>
    signS3RequestCore(method, urlStr, headers, payloadSha256, creds, S3_CRYPTO),
  sha256Bytes: sha256BytesAdapter,
  nowMs: nowMsAdapter,
};
const S3_TRANSPORT: S3TransportFn = (req) =>
  pinnedHttpRequestAdapter(
    req,
    { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter },
    { allowLoopback: true },
  );

export const s3PutObject = (url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<string | null> =>
  s3PutObjectAdapter(url, headers, body, S3_DEPS, S3_TRANSPORT);
export const s3GetObject = (url: string, headers: Readonly<Record<string, string>> = {}): Promise<S3GetObjectResult | null> =>
  s3GetObjectAdapter(url, headers, S3_DEPS, S3_TRANSPORT);
export const s3DeleteObject = (url: string): Promise<void> => s3DeleteObjectAdapter(url, S3_DEPS, S3_TRANSPORT);
export const s3ListKeys = (prefixUrl: string): Promise<readonly string[]> => s3ListKeysAdapter(prefixUrl, S3_DEPS, S3_TRANSPORT);
