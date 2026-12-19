import { createHmac } from "node:crypto";
import { createCapcliError } from "@capcli/protocol";
import { sha256BytesAdapter, sha256HexAdapter } from "./crypto.adapter";
import type { S3GetObjectResult } from "./driver.types";

const S3_TIMEOUT_MS = 30_000;
const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");

export interface S3SigningCreds {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly amzDate: string;
}

const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");

/** Single SigV4 signing point for every S3 call (mirror.wire passes only conditional headers). */
export function signS3RequestCore(
  method: string,
  urlStr: string,
  headers: Readonly<Record<string, string>>,
  payloadSha256: string,
  creds: S3SigningCreds,
): Readonly<Record<string, string>> {
  const u = new URL(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : sha256HexAdapter("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  lowered["x-amz-date"] = creds.amzDate;
  if (creds.sessionToken !== undefined && creds.sessionToken.length > 0) lowered["x-amz-security-token"] = creds.sessionToken;
  const keys = Object.keys(lowered).sort();
  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = keys.join(";");
  const canonicalQuery = [...u.searchParams.entries()]
    .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [
    method.toUpperCase(),
    encS3Path(u.pathname || "/"),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const dateStamp = creds.amzDate.slice(0, 8);
  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, sha256HexAdapter(canonicalRequest)].join("\n");
  const hmacBin = (key: Uint8Array | string, data: string): Uint8Array => {
    const h = createHmac("sha256", key);
    h.update(data, "utf8");
    return new Uint8Array(h.digest());
  };
  let kSigning: Uint8Array | string = `AWS4${creds.secretAccessKey}`;
  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = hmacBin(kSigning, part);
  const signature = [...hmacBin(kSigning, stringToSign)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

const amzNow = (): string => new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
const readCreds = (): S3SigningCreds => {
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
    amzDate: amzNow(),
  };
};
const resolveS3Url = (
  rawUrl: string,
  region: string,
): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } => {
  if (!rawUrl.startsWith("s3://")) {
    const u = new URL(rawUrl);
    const key = u.pathname.replace(/^\/+/, "");
    return { httpUrl: rawUrl, schemePrefix: `${u.origin}/`, key };
  }
  const rest = rawUrl.slice(5);
  const slash = rest.indexOf("/");
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const key = slash === -1 ? "" : rest.slice(slash + 1);
  const custom = (process.env["AWS_ENDPOINT_URL_S3"] ?? process.env["S3_ENDPOINT"])?.replace(/\/+$/, "");
  const httpUrl =
    custom !== undefined && custom.length > 0 ? `${custom}/${bucket}/${key}` : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
};
const assertS3Ok = (status: number, op: string): void => {
  if (status === 412) throw createCapcliError("E_MIRROR_FENCED", `s3 ${op} precondition failed (412)`, "engine");
  if (status < 200 || status >= 300) throw createCapcliError("E_MIRROR_IO", `s3 ${op} HTTP ${status}`, "engine");
};
const signedFetch = (
  method: string,
  httpUrl: string,
  headers: Readonly<Record<string, string>>,
  creds: S3SigningCreds,
  body?: Uint8Array,
): Promise<Response> => {
  const payloadHash = body !== undefined && body.byteLength > 0 ? sha256BytesAdapter(body) : "";
  const signed = signS3RequestCore(method, httpUrl, headers, payloadHash, creds);
  const init: RequestInit = { method, headers: signed, signal: AbortSignal.timeout(S3_TIMEOUT_MS) };
  if (body !== undefined && method !== "GET" && method !== "HEAD") init.body = new Uint8Array(body);
  return fetch(httpUrl, init);
};

export async function s3PutObjectAdapter(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<string | null> {
  const creds = readCreds();
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch("PUT", httpUrl, headers, creds, body);
  await res.body?.cancel().catch(() => undefined);
  assertS3Ok(res.status, "PUT");
  return res.headers.get("etag");
}

export async function s3GetObjectAdapter(url: string, headers: Readonly<Record<string, string>> = {}): Promise<S3GetObjectResult | null> {
  const creds = readCreds();
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch("GET", httpUrl, headers, creds);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  assertS3Ok(res.status, "GET");
  return { bytes: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") };
}

export async function s3DeleteObjectAdapter(url: string): Promise<void> {
  const creds = readCreds();
  const { httpUrl } = resolveS3Url(url, creds.region);
  const res = await signedFetch("DELETE", httpUrl, {}, creds);
  await res.body?.cancel().catch(() => undefined);
  if (res.status !== 404) assertS3Ok(res.status, "DELETE");
}

export async function s3ListKeysAdapter(prefixUrl: string): Promise<readonly string[]> {
  const creds = readCreds();
  const { httpUrl, schemePrefix, key: prefix } = resolveS3Url(prefixUrl, creds.region);
  const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
  const keys: string[] = [];
  let token: string | undefined;
  for (;;) {
    const listUrl = new URL(baseUrl);
    listUrl.searchParams.set("list-type", "2");
    listUrl.searchParams.set("prefix", prefix);
    if (token !== undefined) listUrl.searchParams.set("continuation-token", token);
    const res = await signedFetch("GET", listUrl.toString(), {}, creds);
    assertS3Ok(res.status, "LIST");
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(`${schemePrefix}${unescXml(m[1])}`);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = truncated
      ? (() => {
          const raw = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
          return raw === undefined ? undefined : unescXml(raw);
        })()
      : undefined;
    if (!truncated || token === undefined) break;
  }
  return keys.sort();
}
