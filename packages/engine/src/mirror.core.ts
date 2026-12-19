import { createHmac } from "node:crypto";
import { type MirrorHead, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";

export interface S3SigningCreds {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly amzDate: string;
}

const trimSlash = (prefix: string): string => prefix.replace(/\/+$/, "");
const hmacBin = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();
const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");
const reqNonNegInt = (o: Record<string, unknown>, k: string): number => {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
  return v;
};
const reqStr = (o: Record<string, unknown>, k: string): string => {
  const v = o[k];
  if (typeof v !== "string" || v.length === 0) throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
  return v;
};

export const buildMirrorHeadKeyCore = (prefix: string): string => `${trimSlash(prefix)}/head.json`;

export const buildMirrorBaseKeyCore = (prefix: string, gen: number): string =>
  `${trimSlash(prefix)}/base/${String(gen).padStart(10, "0")}.sqlite.zst`;

export const buildMirrorWalChunkKeyCore = (prefix: string, gen: number, seq: number): string =>
  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/${String(seq).padStart(16, "0")}.wal.zst`;

export const buildMirrorWalPrefixCore = (prefix: string, gen: number): string =>
  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/`;

export const buildMirrorArchiveKeyCore = (prefix: string, filename: string): string =>
  `${trimSlash(prefix)}/archive/${assertSafeRelativePath(filename)}`;

export function signS3RequestCore(
  method: string,
  urlStr: string,
  headers: Readonly<Record<string, string>>,
  payloadSha256: string,
  creds?: S3SigningCreds,
): Readonly<Record<string, string>> {
  const u = new URL(urlStr);
  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : sha256Hex("");
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v.trim();
  lowered["host"] = u.host;
  lowered["x-amz-content-sha256"] = payloadHash;
  if (creds === undefined) return lowered;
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
  const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = hmacBin(hmacBin(hmacBin(hmacBin(`AWS4${creds.secretAccessKey}`, dateStamp), creds.region), "s3"), "aws4_request");
  const signature = hmacBin(kSigning, stringToSign).toString("hex");
  return {
    ...lowered,
    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array => new TextEncoder().encode(canonicalizeJcs(assertStrictJcs(head)));

export const buildMirrorIfNoneMatchHeadersCore = (): Readonly<Record<string, string>> => ({ "if-none-match": "*" });

export function buildMirrorIfMatchHeadersCore(etag: string): Readonly<Record<string, string>> {
  if (etag.length === 0) throw createCapcliError("E_MIRROR_FENCED", "empty etag for If-Match", "engine");
  return { "if-match": etag };
}

export function assertMirrorIdentityCore(dbInstanceId: string, expectedInstanceId: string): void {
  if (dbInstanceId.length === 0 || dbInstanceId !== expectedInstanceId) {
    throw createCapcliError("E_IDENTITY_MISMATCH", `mirror db id ${dbInstanceId} != ${expectedInstanceId}`, "engine");
  }
}

export function decodeMirrorHeadCore(bytes: Uint8Array): MirrorHead {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head: ${err instanceof Error ? err.message : String(err)}`, "engine");
  }
  if (!isJcsObject(parsed)) throw createCapcliError("E_MIRROR_IO", "mirror head must be object", "engine");
  return {
    epoch: reqNonNegInt(parsed, "epoch"),
    holder_id: reqStr(parsed, "holder_id"),
    gen: reqNonNegInt(parsed, "gen"),
    wal_bytes: reqNonNegInt(parsed, "wal_bytes"),
    base_key: reqStr(parsed, "base_key"),
    heartbeat_ts: reqNonNegInt(parsed, "heartbeat_ts"),
  };
}
