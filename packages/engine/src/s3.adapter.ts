import { DiagCode, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import type { S3AdapterDeps, S3GetObjectResult, S3SigningCreds, S3TransportFn, S3TransportResponse } from "./driver.types.js";
import {
  S3_GET_RESPONSE_BYTES,
  S3_LIST_RESPONSE_BYTES,
  S3_MAX_LIST_PAGES,
  S3_SMALL_RESPONSE_BYTES,
  S3_TIMEOUT_MS,
  assertS3HttpUrlAllowedCore,
  assertS3StatusOkCore,
  parseS3ListXmlCore,
  resolveS3UrlCore,
} from "./s3.core.js";

const readCreds = (nowMs: number): S3SigningCreds => {
  const accessKeyId = process.env["AWS_ACCESS_KEY_ID"] ?? "";
  const secretAccessKey = process.env["AWS_SECRET_ACCESS_KEY"] ?? "";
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
    sessionToken: process.env["AWS_SESSION_TOKEN"],
    region: process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1",
    amzDate: new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, ""),
  };
};

const resolveS3Url = (rawUrl: string, region: string): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } =>
  resolveS3UrlCore(rawUrl, region, process.env["AWS_ENDPOINT_URL_S3"] ?? process.env["S3_ENDPOINT"]);

interface SignedFetchInput {
  readonly method: string;
  readonly httpUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly creds: S3SigningCreds;
  readonly deps: S3AdapterDeps;
  readonly transport: S3TransportFn;
  readonly maxBytes: number;
  readonly body?: Uint8Array | undefined;
}

const signedFetch = async (input: SignedFetchInput): Promise<S3TransportResponse> => {
  const { method, httpUrl, headers, creds, deps, transport, maxBytes, body } = input;
  const url = assertS3HttpUrlAllowedCore(httpUrl);
  const payloadHash = body !== undefined && body.byteLength > 0 ? deps.sha256Bytes(body) : "";
  const signed = deps.signRequest(method, httpUrl, headers, payloadHash, creds);
  const res = await transport({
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

export async function s3PutObjectAdapter(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  deps: S3AdapterDeps,
  transport: S3TransportFn,
): Promise<string | null> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch({ method: "PUT", httpUrl, headers, creds, deps, transport, maxBytes: S3_SMALL_RESPONSE_BYTES, body });
  assertS3StatusOkCore(res.status, "PUT");
  return res.headers["etag"] ?? null;
}

export async function s3GetObjectAdapter(
  url: string,
  headers: Readonly<Record<string, string>>,
  deps: S3AdapterDeps,
  transport: S3TransportFn,
): Promise<S3GetObjectResult | null> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch({ method: "GET", httpUrl, headers, creds, deps, transport, maxBytes: S3_GET_RESPONSE_BYTES });
  if (res.status === 404) return null;
  assertS3StatusOkCore(res.status, "GET");
  return { bytes: res.body, etag: res.headers["etag"] ?? null };
}

export async function s3DeleteObjectAdapter(url: string, deps: S3AdapterDeps, transport: S3TransportFn): Promise<void> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch({ method: "DELETE", httpUrl, headers: {}, creds, deps, transport, maxBytes: S3_SMALL_RESPONSE_BYTES });
  if (res.status !== 404) assertS3StatusOkCore(res.status, "DELETE");
}

export async function s3ListKeysAdapter(prefixUrl: string, deps: S3AdapterDeps, transport: S3TransportFn): Promise<readonly string[]> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl, schemePrefix, key: prefix } = resolveS3Url(prefixUrl, creds.region);
  const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < S3_MAX_LIST_PAGES; page += 1) {
    const listUrl = new URL(baseUrl);
    listUrl.searchParams.set("list-type", "2");
    listUrl.searchParams.set("prefix", prefix);
    if (token !== undefined) listUrl.searchParams.set("continuation-token", token);
    const res = await signedFetch({
      method: "GET",
      httpUrl: listUrl.toString(),
      headers: {},
      creds,
      deps,
      transport,
      maxBytes: S3_LIST_RESPONSE_BYTES,
    });
    assertS3StatusOkCore(res.status, "LIST");
    const page = parseS3ListXmlCore(decodeUtf8(res.body));
    for (const k of page.keys) keys.push(`${schemePrefix}${k}`);
    token = page.continuationToken ?? undefined;
    if (page.continuationToken === null) return keys.sort();
  }
  throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "s3 LIST page limit exceeded", culprit: "engine" });
}
