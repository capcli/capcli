import { DiagCode, type HashFn, cmpLex, createCapcliError, isLoopbackHost, objectEntries, utf8Bytes } from "@capcli/protocol";
import type { S3Credentials } from "./driver.types.js";

export interface S3SigningCreds extends S3Credentials {
  readonly amzDate: string;
}

export const S3_TIMEOUT_MS = 15_000;
export const S3_SMALL_RESPONSE_BYTES = 1_048_576;
export const S3_LIST_RESPONSE_BYTES = 16_777_216;
export const S3_GET_RESPONSE_BYTES = 268_435_456;
export const S3_MAX_LIST_PAGES = 10_000;

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");

const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");

export function signS3RequestCore(input: {
  readonly method: string;
  readonly urlStr: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly creds: S3SigningCreds;
  readonly crypto: { readonly sha256Hex: HashFn; readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array };
}): Readonly<Record<string, string>> {
  const { method, urlStr, headers, payloadSha256, creds, crypto } = input;
  const u = new URL(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : crypto.sha256Hex("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of objectEntries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  lowered["x-amz-date"] = creds.amzDate;
  if (creds.sessionToken !== undefined && creds.sessionToken.length > 0) lowered["x-amz-security-token"] = creds.sessionToken;
  const keys = Object.keys(lowered).sort(cmpLex);
  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = keys.join(";");
  const canonicalQuery = [...u.searchParams.entries()]
    .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? cmpLex(a[1], b[1]) : cmpLex(a[0], b[0])))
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
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, crypto.sha256Hex(canonicalRequest)].join("\n");
  let kSigning: Uint8Array = utf8Bytes(`AWS4${creds.secretAccessKey}`);
  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = crypto.hmacSha256Bytes(kSigning, part);
  const signature = [...crypto.hmacSha256Bytes(kSigning, stringToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function assertS3HttpUrlAllowedCore(httpUrl: string): URL {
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
}

function assertValidS3BucketKeyCore(bucket: string, key: string): void {
  if (bucket.length === 0 || /[\s\\]/.test(bucket) || bucket.includes("..") || /[\0\r\n]/.test(key)) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "invalid s3 bucket or key", culprit: "caller" });
  }
}

export function resolveS3UrlCore(
  rawUrl: string,
  region: string,
  customEndpoint: string | undefined,
): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } {
  if (!rawUrl.startsWith("s3://")) {
    const u = assertS3HttpUrlAllowedCore(rawUrl);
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
  assertValidS3BucketKeyCore(bucket, key);
  const custom = customEndpoint?.replace(/\/+$/, "");
  const httpUrl =
    custom !== undefined && custom.length > 0 ? `${custom}/${bucket}/${key}` : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
  assertS3HttpUrlAllowedCore(httpUrl);
  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
}

export function assertS3StatusOkCore(status: number, op: string): void {
  if (status >= 300 && status < 400)
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `s3 ${op} redirect refused (HTTP ${status})`, culprit: "caller" });
  if (status === 412)
    throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: `s3 ${op} precondition failed (412)`, culprit: "engine" });
  if (status < 200 || status >= 300)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `s3 ${op} HTTP ${status}`, culprit: "engine" });
}

interface S3ListPageXml {
  readonly keys: readonly string[];
  readonly continuationToken: string | null;
}

export function parseS3ListXmlCore(xml: string): S3ListPageXml {
  const keys: string[] = [];
  for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(unescXml(m[1]));
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const rawToken = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { keys, continuationToken: truncated && rawToken !== undefined ? unescXml(rawToken) : null };
}

const floorDivCore = (a: number, b: number): number => Math.floor(a / b);

/** AWS SigV4 x-amz-date stamp (YYYYMMDDTHHMMSSZ) from injected epoch ms (civil-from-days). */
export function formatAmzDateCore(nowMs: number): string {
  const days = floorDivCore(nowMs, 86_400_000);
  const dayMs = nowMs - days * 86_400_000;
  const z = days + 719_468;
  const era = floorDivCore(z, 146_097);
  const doe = z - era * 146_097;
  const yoe = floorDivCore(doe - floorDivCore(doe, 1_460) + floorDivCore(doe, 36_524) - floorDivCore(doe, 146_096), 365);
  const doy = doe - (365 * yoe + floorDivCore(yoe, 4) - floorDivCore(yoe, 100));
  const mp = floorDivCore(5 * doy + 2, 153);
  const day = doy - floorDivCore(153 * mp + 2, 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  const hour = floorDivCore(dayMs, 3_600_000);
  const minute = floorDivCore(dayMs - hour * 3_600_000, 60_000);
  const second = floorDivCore(dayMs - hour * 3_600_000 - minute * 60_000, 1_000);
  return `${String(year).padStart(4, "0")}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}Z`;
}
