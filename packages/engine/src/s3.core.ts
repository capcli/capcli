import {
  DiagCode,
  type HashFn,
  assertSafeEgressUrl,
  cmpLex,
  failCore,
  floorDivCore,
  objectEntries,
  parseUrl,
  utf8Bytes,
} from "@capcli/protocol";
import type { S3Credentials } from "./engine.types.js";

export interface S3SigningCreds extends S3Credentials {
  readonly amz_date: string;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

export function formatAmzDateCore(nowMs: number): string {
  const totalSeconds = floorDivCore(nowMs, 1_000);
  const days = floorDivCore(totalSeconds, 86_400);
  const secsOfDay = totalSeconds - days * 86_400;
  const z = days + 719_468;
  const era = floorDivCore(z, 146_097);
  const doe = z - era * 146_097;
  const yoe = floorDivCore(doe - floorDivCore(doe, 1_460) + floorDivCore(doe, 36_524) - floorDivCore(doe, 146_096), 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + floorDivCore(yoe, 4) - floorDivCore(yoe, 100));
  const mp = floorDivCore(5 * doy + 2, 153);
  const day = doy - floorDivCore(153 * mp + 2, 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = month <= 2 ? y + 1 : y;
  const hour = floorDivCore(secsOfDay, 3_600);
  const minute = floorDivCore(secsOfDay - hour * 3_600, 60);
  const second = secsOfDay - hour * 3_600 - minute * 60;
  return `${String(year).padStart(4, "0")}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}Z`;
}

export const S3_TIMEOUT_MS = 15_000;
export const S3_SMALL_RESPONSE_BYTES = 1_048_576;
export const S3_LIST_RESPONSE_BYTES = 16_777_216;
export const S3_GET_RESPONSE_BYTES = 268_435_456;
export const S3_MAX_LIST_PAGES = 10_000;

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlTextCore(raw: string): string {
  let out = "";
  let rest = raw;
  for (;;) {
    const amp = rest.indexOf("&");
    if (amp === -1) return out + rest;
    out += rest.slice(0, amp);
    const semi = rest.indexOf(";", amp);
    if (semi === -1) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains unterminated entity reference", "engine");
    const body = rest.slice(amp + 1, semi);
    const named = XML_ENTITIES[body];
    if (named !== undefined) {
      out += named;
    } else if (/^#[0-9]+$/.test(body) || /^#[xX][0-9a-fA-F]+$/.test(body)) {
      const codePoint = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      const valid =
        Number.isSafeInteger(codePoint) &&
        ((codePoint >= 0x20 && codePoint <= 0xd7ff) ||
          codePoint === 0x9 ||
          codePoint === 0xa ||
          codePoint === 0xd ||
          (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
          (codePoint >= 0x10000 && codePoint <= 0x10ffff));
      if (!valid) failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML contains invalid numeric entity &${body};`, "engine");
      out += String.fromCodePoint(codePoint);
    } else {
      failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML contains unknown entity &${body};`, "engine");
    }
    rest = rest.slice(semi + 1);
  }
}

type S3ListXmlElement = "Key" | "IsTruncated" | "NextContinuationToken";

interface XmlElementPatterns {
  readonly open: RegExp;
  readonly pair: RegExp;
}

const XML_ELEMENT_PATTERNS: Readonly<Record<S3ListXmlElement, XmlElementPatterns>> = {
  Key: {
    open: /<(?:[A-Za-z_][\w.-]*:)?Key(?:\s[^>]*)?>/g,
    pair: /<((?:[A-Za-z_][\w.-]*:)?)Key(?:\s[^>]*)?>([^<]*)<\/\1Key\s*>/g,
  },
  IsTruncated: {
    open: /<(?:[A-Za-z_][\w.-]*:)?IsTruncated(?:\s[^>]*)?>/g,
    pair: /<((?:[A-Za-z_][\w.-]*:)?)IsTruncated(?:\s[^>]*)?>([^<]*)<\/\1IsTruncated\s*>/g,
  },
  NextContinuationToken: {
    open: /<(?:[A-Za-z_][\w.-]*:)?NextContinuationToken(?:\s[^>]*)?>/g,
    pair: /<((?:[A-Za-z_][\w.-]*:)?)NextContinuationToken(?:\s[^>]*)?>([^<]*)<\/\1NextContinuationToken\s*>/g,
  },
};

function extractXmlElementsCore(xml: string, name: S3ListXmlElement): readonly string[] {
  const patterns = XML_ELEMENT_PATTERNS[name];
  const opens = [...xml.matchAll(patterns.open)].length;
  const values = [...xml.matchAll(patterns.pair)].map((m) => decodeXmlTextCore(m[2] ?? ""));
  if (opens !== values.length) failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML contains malformed <${name}> element`, "engine");
  return values;
}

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
  const u = parseUrl(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : crypto.sha256Hex("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of objectEntries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  lowered["x-amz-date"] = creds.amz_date;
  if (creds.session_token !== undefined && creds.session_token.length > 0) lowered["x-amz-security-token"] = creds.session_token;
  const keys = Object.keys(lowered).sort(cmpLex);
  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = keys.join(";");
  const queryPairs: (readonly [string, string])[] =
    u.search.length <= 1
      ? []
      : u.search
          .slice(1)
          .split("&")
          .filter((pair) => pair.length > 0)
          .map((pair) => {
            const eq = pair.indexOf("=");
            const rawKey = eq === -1 ? pair : pair.slice(0, eq);
            const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
            return [decodeURIComponent(rawKey.replaceAll("+", " ")), decodeURIComponent(rawValue.replaceAll("+", " "))] as const;
          });
  const canonicalQuery = queryPairs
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
  const dateStamp = creds.amz_date.slice(0, 8);
  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amz_date, scope, crypto.sha256Hex(canonicalRequest)].join("\n");
  let kSigning: Uint8Array = utf8Bytes(`AWS4${creds.secret_access_key}`);
  for (const part of [dateStamp, creds.region, "s3", "aws4_request"]) kSigning = crypto.hmacSha256Bytes(kSigning, part);
  const signature = [...crypto.hmacSha256Bytes(kSigning, stringToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.access_key_id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function assertValidS3BucketKeyCore(bucket: string, key: string): void {
  if (bucket.length === 0 || /[\s\\]/.test(bucket) || bucket.includes("..") || /[\0\r\n]/.test(key)) {
    failCore(DiagCode.E_IO_SSRF, "invalid s3 bucket or key", "caller");
  }
}

export function resolveS3UrlCore(
  rawUrl: string,
  region: string,
  customEndpoint: string | undefined,
): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } {
  if (!rawUrl.startsWith("s3://")) {
    const u = assertSafeEgressUrl(rawUrl, { s3: true });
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
  assertSafeEgressUrl(httpUrl, { s3: true });
  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
}

export function assertS3StatusOkCore(status: number, op: string): void {
  if (status >= 300 && status < 400) failCore(DiagCode.E_IO_SSRF, `s3 ${op} redirect refused (HTTP ${status})`, "caller");
  if (status === 412) failCore(DiagCode.E_MIRROR_FENCED, `s3 ${op} precondition failed (412)`, "engine");
  if (status < 200 || status >= 300) failCore(DiagCode.E_MIRROR_IO, `s3 ${op} HTTP ${status}`, "engine");
}

interface S3ListPageXml {
  readonly keys: readonly string[];
  readonly continuationToken: string | null;
}

export function parseS3ListXmlCore(xml: string): S3ListPageXml {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml))
    failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains DOCTYPE or ENTITY declaration", "engine");
  if (xml.includes("<![CDATA[")) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains CDATA section", "engine");
  if (/<(?:[A-Za-z_][\w.-]*:)?Error(?:\s[^>]*)?>/.test(xml)) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains Error element", "engine");
  const keys = extractXmlElementsCore(xml, "Key");
  const truncatedValues = extractXmlElementsCore(xml, "IsTruncated").map((v) => v.trim());
  for (const value of truncatedValues)
    if (value !== "true" && value !== "false")
      failCore(DiagCode.E_MIRROR_IO, `s3 LIST XML IsTruncated is not a boolean: ${value}`, "engine");
  const truncated = truncatedValues.includes("true");
  const tokens = extractXmlElementsCore(xml, "NextContinuationToken");
  if (tokens.length > 1) failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML contains multiple NextContinuationToken elements", "engine");
  const token = tokens[0];
  if (truncated && (token === undefined || token.length === 0))
    failCore(DiagCode.E_MIRROR_IO, "s3 LIST XML IsTruncated=true without NextContinuationToken", "engine");
  return { keys, continuationToken: truncated && token !== undefined ? token : null };
}
