import { DiagCode, createCapcliError, decodeUtf8, isLoopbackHost } from "@capcli/protocol";
import type { PinnedHttpRequest, S3AdapterDeps, S3GetObjectResult, S3SigningCreds } from "./driver.types.js";

const S3_TIMEOUT_MS = 15_000;
const S3_SMALL_RESPONSE_BYTES = 1_048_576;
const S3_LIST_RESPONSE_BYTES = 16_777_216;
const S3_GET_RESPONSE_BYTES = 268_435_456;
const S3_MAX_LIST_PAGES = 10_000;
const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");

export type S3TransportRequest = Omit<PinnedHttpRequest, "egressHosts">;

export interface S3TransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type S3TransportFn = (req: S3TransportRequest) => Promise<S3TransportResponse>;

const amzNow = (nowMs: number): string => new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, "");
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
    amzDate: amzNow(nowMs),
  };
};

const assertS3HttpUrlAllowed = (httpUrl: string): URL => {
  let url: URL;
  try {
    url = new URL(httpUrl);
  } catch {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "invalid s3 endpoint url", culprit: "caller" });
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "s3 endpoint url must not embed credentials", culprit: "caller" });
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "s3 endpoint must be https or loopback http", culprit: "caller" });
};

const assertValidS3BucketKey = (bucket: string, key: string): void => {
  if (bucket.length === 0 || /[\s\\]/.test(bucket) || bucket.includes("..") || /[\0\r\n]/.test(key)) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "invalid s3 bucket or key", culprit: "caller" });
  }
};

const resolveS3Url = (
  rawUrl: string,
  region: string,
): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } => {
  if (!rawUrl.startsWith("s3://")) {
    const u = assertS3HttpUrlAllowed(rawUrl);
    const path = u.pathname.replace(/^\/+/, "");
    const slash = path.indexOf("/");
    const bucket = slash === -1 ? path : path.slice(0, slash);
    const key = slash === -1 ? "" : path.slice(slash + 1);
    return { httpUrl: rawUrl, schemePrefix: `${u.origin}/${bucket}/`, key };
  }
  const rest = rawUrl.slice(5);
  const slash = rest.indexOf("/");
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const key = slash === -1 ? "" : rest.slice(slash + 1);
  assertValidS3BucketKey(bucket, key);
  const custom = (process.env["AWS_ENDPOINT_URL_S3"] ?? process.env["S3_ENDPOINT"])?.replace(/\/+$/, "");
  const httpUrl =
    custom !== undefined && custom.length > 0 ? `${custom}/${bucket}/${key}` : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
  assertS3HttpUrlAllowed(httpUrl);
  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
};

const assertS3Ok = (status: number, op: string): void => {
  if (status >= 300 && status < 400)
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `s3 ${op} redirect refused (HTTP ${status})`, culprit: "caller" });
  if (status === 412)
    throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: `s3 ${op} precondition failed (412)`, culprit: "engine" });
  if (status < 200 || status >= 300)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `s3 ${op} HTTP ${status}`, culprit: "engine" });
};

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
  const url = assertS3HttpUrlAllowed(httpUrl);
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
  assertS3Ok(res.status, "PUT");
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
  assertS3Ok(res.status, "GET");
  return { bytes: res.body, etag: res.headers["etag"] ?? null };
}

export async function s3DeleteObjectAdapter(url: string, deps: S3AdapterDeps, transport: S3TransportFn): Promise<void> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch({ method: "DELETE", httpUrl, headers: {}, creds, deps, transport, maxBytes: S3_SMALL_RESPONSE_BYTES });
  if (res.status !== 404) assertS3Ok(res.status, "DELETE");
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
    assertS3Ok(res.status, "LIST");
    const xml = decodeUtf8(res.body);
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(`${schemePrefix}${unescXml(m[1])}`);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const rawToken = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
    token = truncated && rawToken !== undefined ? unescXml(rawToken) : undefined;
    if (!truncated || token === undefined) return keys.sort();
  }
  throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: "s3 LIST page limit exceeded", culprit: "engine" });
}
