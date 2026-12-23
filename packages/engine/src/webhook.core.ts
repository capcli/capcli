import {
  DIAGNOSTIC_CODE_PERMIT_INVALID,
  DiagCode,
  type JcsObject,
  type JcsValue,
  type WebhookScheme,
  createCapcliError,
  fromEntries,
  getDotPath,
  isJcsObject,
  objectEntries,
  parseJcs,
  parseSignalTarget,
  utf8Bytes,
} from "@capcli/protocol";

const hdr = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of objectEntries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};

export interface WebhookCryptoDeps {
  readonly hmacSha256Hex: (key: string, message: string) => string;
  readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array;
  readonly timingSafeEqBuf: (a: Uint8Array, b: Uint8Array) => boolean;
  readonly decodeBase64: (encoded: string) => Uint8Array;
  readonly decodeHex: (encoded: string) => Uint8Array;
  readonly verifyEd25519: (publicKey: string, signedPayload: string, signature: Uint8Array) => Promise<boolean>;
}

const assertTs = (rawTs: string, toleranceSeconds: number, nowMs: number): void => {
  const ts = Number(rawTs);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1_000 - ts) > toleranceSeconds) {
    throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "webhook timestamp outside tolerance", culprit: "caller" });
  }
};

const stripeParts = (sigHdr: string): { readonly ts: string; readonly v1s: readonly string[] } => {
  let ts = "";
  const v1s: string[] = [];
  for (const part of sigHdr.split(",")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") ts = v;
    else if (k === "v1" && v.length > 0) v1s.push(v);
  }
  return { ts, v1s };
};

const getPath = (obj: JcsObject, pathExpr: string): JcsValue | undefined => {
  const hit = getDotPath(obj, pathExpr.replace(/^\$\./, ""));
  return hit.found ? hit.value : undefined;
};

const coerceKey = (val: JcsValue | undefined): string | undefined => {
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return undefined;
};

export function buildWebhookSignaturePayloadCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
): string {
  if (scheme === "hmac_sha256") return rawBody;
  if (scheme === "stripe_v1") {
    const { ts } = stripeParts(hdr(headers, "stripe-signature"));
    if (ts.length === 0)
      throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "missing stripe timestamp", culprit: "caller" });
    return `${ts}.${rawBody}`;
  }
  if (scheme === "rfc_standard") {
    const id = hdr(headers, "webhook-id");
    const ts = hdr(headers, "webhook-timestamp");
    if (id.length === 0 || ts.length === 0)
      throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "missing standard webhook headers", culprit: "caller" });
    return `${id}.${ts}.${rawBody}`;
  }
  const ts = hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp");
  if (ts.length === 0)
    throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "missing ed25519 timestamp", culprit: "caller" });
  return `${ts}.${rawBody}`;
}

export function extractWebhookFields(
  rawBody: string,
  scopeKey?: string,
  scopeKeyFrom?: string,
  partitionKeyFrom?: string,
  payloadMap?: Readonly<Record<string, string>>,
): { readonly scopeKey: string; readonly partitionKey?: string | undefined; readonly payload: JcsObject } {
  const parsed = parseJcs(rawBody);
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook body must be JSON object", culprit: "caller" });
  const fromScope = scopeKeyFrom !== undefined ? coerceKey(getPath(parsed, scopeKeyFrom)) : undefined;
  const partitionKey = partitionKeyFrom !== undefined ? coerceKey(getPath(parsed, partitionKeyFrom)) : undefined;
  const payload: JcsObject =
    payloadMap !== undefined
      ? fromEntries(objectEntries(payloadMap).map(([outK, srcPath]) => [outK, getPath(parsed, srcPath) ?? null]))
      : parsed;
  return { scopeKey: scopeKey ?? fromScope ?? "", ...(partitionKey !== undefined ? { partitionKey } : {}), payload };
}

interface WebhookVerifyInput {
  readonly headers: Readonly<Record<string, string>>;
  readonly signedPayload: string;
  readonly secrets: readonly string[];
  readonly toleranceSeconds: number;
  readonly nowMs: number;
  readonly deps: WebhookCryptoDeps;
}

type SchemeVerifier = (input: WebhookVerifyInput) => Promise<boolean> | boolean;

const SCHEME_VERIFIERS: Readonly<Record<WebhookScheme, SchemeVerifier>> = {
  hmac_sha256: ({ headers, signedPayload, secrets, deps }) => {
    const given = (hdr(headers, "x-hub-signature-256") || hdr(headers, "x-signature") || hdr(headers, "webhook-signature"))
      .replace(/^sha256=/i, "")
      .toLowerCase();
    if (given.length === 0) return false;
    const givenBytes = deps.decodeHex(given);
    return secrets.some((s) => deps.timingSafeEqBuf(deps.hmacSha256Bytes(utf8Bytes(s), signedPayload), givenBytes));
  },
  stripe_v1: ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    const { ts, v1s } = stripeParts(hdr(headers, "stripe-signature"));
    assertTs(ts, tol, now);
    return secrets.some((s) => {
      const exp = utf8Bytes(deps.hmacSha256Hex(s, signedPayload));
      return v1s.some((v) => deps.timingSafeEqBuf(exp, utf8Bytes(v.toLowerCase())));
    });
  },
  rfc_standard: ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    assertTs(hdr(headers, "webhook-timestamp"), tol, now);
    const sigs = hdr(headers, "webhook-signature")
      .split(/\s+/)
      .filter((p) => p.startsWith("v1,"))
      .map((p) => p.slice(3));
    if (sigs.length === 0) return false;
    return secrets.some((s) => {
      const exp = deps.hmacSha256Bytes(deps.decodeBase64(s.replace(/^whsec_/, "")), signedPayload);
      return sigs.some((sig) => deps.timingSafeEqBuf(exp, deps.decodeBase64(sig)));
    });
  },
  ed25519: async ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    assertTs(hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp"), tol, now);
    const rawSig = hdr(headers, "x-signature-ed25519") || hdr(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBytes = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? deps.decodeHex(rawSig) : deps.decodeBase64(rawSig);
    for (const pub of secrets) if (await deps.verifyEd25519(pub, signedPayload, sigBytes)) return true;
    return false;
  },
};

export async function assertWebhookSignatureCore(input: {
  readonly scheme: WebhookScheme;
  readonly headers: Readonly<Record<string, string>>;
  readonly signedPayload: string;
  readonly secrets: readonly string[];
  readonly toleranceSeconds: number;
  readonly nowMs: number;
  readonly deps: WebhookCryptoDeps;
}): Promise<void> {
  const { scheme, headers, signedPayload, secrets, toleranceSeconds, nowMs, deps } = input;
  if (secrets.length === 0)
    throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "missing webhook secret", culprit: "caller" });
  const ok = await SCHEME_VERIFIERS[scheme]({ headers, signedPayload, secrets, toleranceSeconds, nowMs, deps });
  if (!ok) throw createCapcliError({ code: DIAGNOSTIC_CODE_PERMIT_INVALID, remedy: "invalid webhook signature", culprit: "caller" });
}

export function isWebhookJsonContentTypeCore(headers: Readonly<Record<string, string>>): boolean {
  const contentType = hdr(headers, "content-type").split(";")[0]?.trim().toLowerCase() ?? "";
  return contentType === "application/json" || contentType.endsWith("+json");
}

export function deriveWebhookDedupKeyCore(
  resourceId: string,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
  _signedPayload: string,
  sha256Hex: (text: string) => string,
): string {
  const headerEventId = hdr(headers, "webhook-id").trim();
  if (headerEventId.length > 0) return `wh:${resourceId}:evt:${headerEventId}`;
  try {
    const parsed = parseJcs(rawBody);
    if (isJcsObject(parsed) && typeof parsed["id"] === "string" && parsed["id"].length > 0) {
      return `wh:${resourceId}:evt:${parsed["id"]}`;
    }
    if (isJcsObject(parsed) && typeof parsed["id"] === "number" && Number.isFinite(parsed["id"])) {
      return `wh:${resourceId}:evt:${String(parsed["id"])}`;
    }
  } catch {
    return `wh:${resourceId}:sig:${sha256Hex(rawBody)}`;
  }
  return `wh:${resourceId}:sig:${sha256Hex(rawBody)}`;
}

export function formatWebhookTarget(baseTarget: string, partitionKey?: string): string {
  if (partitionKey === undefined || partitionKey.length === 0) return baseTarget;
  const p = parseSignalTarget(baseTarget);
  return p.kind === "cell" && p.partitionKey === undefined ? `${p.cellId}:${partitionKey}.${p.msgName}` : baseTarget;
}
