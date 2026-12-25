import { DiagCode, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import { hmacSha256Bytes, pinnedHttpRequest, readEnvVar, sha256Bytes, sha256Hex } from "@capcli/runtime";
import { formatAmzDateCore } from "./civil-date.core.js";
import type { S3Credentials, S3Deps, S3GetObjectResult, S3TransportFn, S3TransportResponse } from "./driver.types.js";
import {
  type S3SigningCreds,
  S3_GET_RESPONSE_BYTES,
  S3_LIST_RESPONSE_BYTES,
  S3_MAX_LIST_PAGES,
  S3_SMALL_RESPONSE_BYTES,
  S3_TIMEOUT_MS,
  assertS3HttpUrlAllowedCore,
  assertS3StatusOkCore,
  parseS3ListXmlCore,
  resolveS3UrlCore,
  signS3RequestCore,
} from "./s3.core.js";

/**
 * Explicit env entrypoint: callers that deploy with AWS env vars read them
 * here once and pass S3Deps down. Engine internals never read env hiddenly.
 */
export function readS3CredentialsFromEnv(): S3Credentials {
  const accessKeyId = readEnvVar("AWS_ACCESS_KEY_ID") ?? "";
  const secretAccessKey = readEnvVar("AWS_SECRET_ACCESS_KEY") ?? "";
  if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
    throw createCapcliError({
      code: DiagCode.E_MISSING_SECRET,
      remedy: "missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY",
      culprit: "caller",
    });
  }
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken: readEnvVar("AWS_SESSION_TOKEN"),
    region: readEnvVar("AWS_REGION") ?? readEnvVar("AWS_DEFAULT_REGION") ?? "us-east-1",
    endpoint: readEnvVar("AWS_ENDPOINT_URL_S3") ?? readEnvVar("S3_ENDPOINT"),
  };
}

const signingCredsOf = (deps: S3Deps): S3SigningCreds => ({
  ...deps.credentials,
  amzDate: formatAmzDateCore(deps.nowMs()),
});

const transportOf = (deps: S3Deps): S3TransportFn => deps.transport ?? ((req) => pinnedHttpRequest(req, { allowLoopback: true }));

interface SignedFetchInput {
  readonly method: string;
  readonly httpUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly deps: S3Deps;
  readonly maxBytes: number;
  readonly body?: Uint8Array | undefined;
}

const signedFetch = async (input: SignedFetchInput): Promise<S3TransportResponse> => {
  const { method, httpUrl, headers, deps, maxBytes, body } = input;
  const url = assertS3HttpUrlAllowedCore(httpUrl);
  const payloadHash = body !== undefined && body.byteLength > 0 ? sha256Bytes(body) : "";
  const signed = signS3RequestCore({
    method,
    urlStr: httpUrl,
    headers,
    payloadSha256: payloadHash,
    creds: signingCredsOf(deps),
    crypto: { sha256Hex, hmacSha256Bytes },
  });
  const res = await transportOf(deps)({
    url: httpUrl,
    method,
    headers: signed,
    body: body !== undefined && method !== "GET" && method !== "HEAD" ? body : undefined,
    httpsOnly: url.protocol === "https:",
    maxBytes,
    timeoutMs: S3_TIMEOUT_MS,
  });
  if (res.status >= 300 && res.status < 400) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `s3 ${method} redirect refused (HTTP ${res.status})`, culprit: "caller" });
  }
  return res;
};

const resolveUrl = (deps: S3Deps, rawUrl: string) => resolveS3UrlCore(rawUrl, deps.credentials.region, deps.credentials.endpoint);

export async function s3PutObject(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  deps: S3Deps,
): Promise<string | null> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "PUT", httpUrl, headers, deps, maxBytes: S3_SMALL_RESPONSE_BYTES, body });
  assertS3StatusOkCore(res.status, "PUT");
  return res.headers["etag"] ?? null;
}

export async function s3GetObject(url: string, headers: Readonly<Record<string, string>>, deps: S3Deps): Promise<S3GetObjectResult | null> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "GET", httpUrl, headers, deps, maxBytes: S3_GET_RESPONSE_BYTES });
  if (res.status === 404) return null;
  assertS3StatusOkCore(res.status, "GET");
  return { bytes: res.body, etag: res.headers["etag"] ?? null };
}

export async function s3DeleteObject(url: string, deps: S3Deps): Promise<void> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "DELETE", httpUrl, headers: {}, deps, maxBytes: S3_SMALL_RESPONSE_BYTES });
  if (res.status !== 404) assertS3StatusOkCore(res.status, "DELETE");
}

export async function s3ListKeys(prefixUrl: string, deps: S3Deps): Promise<readonly string[]> {
  const { httpUrl, schemePrefix, key: prefix } = resolveUrl(deps, prefixUrl);
  const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < S3_MAX_LIST_PAGES; page += 1) {
    const listUrl = new URL(baseUrl);
    listUrl.searchParams.set("list-type", "2");
    listUrl.searchParams.set("prefix", prefix);
    if (token !== undefined) listUrl.searchParams.set("continuation-token", token);
    const res = await signedFetch({ method: "GET", httpUrl: listUrl.toString(), headers: {}, deps, maxBytes: S3_LIST_RESPONSE_BYTES });
    assertS3StatusOkCore(res.status, "LIST");
    const parsed = parseS3ListXmlCore(decodeUtf8(res.body));
    for (const k of parsed.keys) keys.push(`${schemePrefix}${k}`);
    token = parsed.continuationToken ?? undefined;
    if (parsed.continuationToken === null) return keys.sort();
  }
  throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "s3 LIST page limit exceeded", culprit: "engine" });
}
