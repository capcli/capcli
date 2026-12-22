import { createCapcliError } from "@capcli/protocol";
import type { S3AdapterDeps, S3GetObjectResult, S3SigningCreds } from "./engine-registry.types.js";

const S3_TIMEOUT_MS = 15_000;
const S3_SMALL_RESPONSE_BYTES = 1_048_576;
const S3_LIST_RESPONSE_BYTES = 16_777_216;
const S3_GET_RESPONSE_BYTES = 268_435_456;
const S3_MAX_LIST_PAGES = 10_000;
const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");

export interface S3TransportRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
  readonly httpsOnly: boolean;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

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
    throw createCapcliError("E_MISSING_SECRET", "missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY", "caller");
  }
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken: process.env["AWS_SESSION_TOKEN"],
    region: process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1",
    amzDate: amzNow(nowMs),
  };
};

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host.startsWith("127.");
};

const assertS3HttpUrlAllowed = (httpUrl: string): URL => {
  let url: URL;
  try {
    url = new URL(httpUrl);
  } catch {
    throw createCapcliError("E_IO_SSRF", "invalid s3 endpoint url", "caller");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw createCapcliError("E_IO_SSRF", "s3 endpoint url must not embed credentials", "caller");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw createCapcliError("E_IO_SSRF", "s3 endpoint must be https or loopback http", "caller");
};

const assertValidS3BucketKey = (bucket: string, key: string): void => {
  if (bucket.length === 0 || /[\s\\]/.test(bucket) || bucket.includes("..") || /[\0\r\n]/.test(key)) {
    throw createCapcliError("E_IO_SSRF", "invalid s3 bucket or key", "caller");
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
  if (status >= 300 && status < 400) throw createCapcliError("E_IO_SSRF", `s3 ${op} redirect refused (HTTP ${status})`, "caller");
  if (status === 412) throw createCapcliError("E_MIRROR_FENCED", `s3 ${op} precondition failed (412)`, "engine");
  if (status < 200 || status >= 300) throw createCapcliError("E_MIRROR_IO", `s3 ${op} HTTP ${status}`, "engine");
};

const signedFetch = async (
  method: string,
  httpUrl: string,
  headers: Readonly<Record<string, string>>,
  creds: S3SigningCreds,
  deps: S3AdapterDeps,
  transport: S3TransportFn,
  maxBytes: number,
  body?: Uint8Array,
): Promise<S3TransportResponse> => {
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
    throw createCapcliError("E_IO_SSRF", `s3 ${method} redirect refused (HTTP ${res.status})`, "caller");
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
  const res = await signedFetch("PUT", httpUrl, headers, creds, deps, transport, S3_SMALL_RESPONSE_BYTES, body);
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
  const res = await signedFetch("GET", httpUrl, headers, creds, deps, transport, S3_GET_RESPONSE_BYTES);
  if (res.status === 404) return null;
  assertS3Ok(res.status, "GET");
  return { bytes: res.body, etag: res.headers["etag"] ?? null };
}

export async function s3DeleteObjectAdapter(url: string, deps: S3AdapterDeps, transport: S3TransportFn): Promise<void> {
  const creds = readCreds(deps.nowMs());
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch("DELETE", httpUrl, {}, creds, deps, transport, S3_SMALL_RESPONSE_BYTES);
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
    const res = await signedFetch("GET", listUrl.toString(), {}, creds, deps, transport, S3_LIST_RESPONSE_BYTES);
    assertS3Ok(res.status, "LIST");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(res.body);
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(`${schemePrefix}${unescXml(m[1])}`);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const rawToken = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
    token = truncated && rawToken !== undefined ? unescXml(rawToken) : undefined;
    if (!truncated || token === undefined) return keys.sort();
  }
  throw createCapcliError("E_MIRROR_IO", "s3 LIST page limit exceeded", "engine");
}
