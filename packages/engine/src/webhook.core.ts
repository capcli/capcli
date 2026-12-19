import {
  type JcsObject,
  type JcsValue,
  type WebhookScheme,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";

const hdr = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};

export interface WebhookCryptoDeps {
  readonly hmacSha256Hex: (key: string, message: string) => string;
  readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array;
  readonly timingSafeEqBuf: (a: Uint8Array, b: Uint8Array) => boolean;
  readonly decodeBase64: (encoded: string) => Uint8Array;
  readonly decodeHex: (encoded: string) => Uint8Array;
  readonly verifyEd25519: (publicKey: string, signedPayload: string, signature: Uint8Array) => boolean;
}

const utf8Bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const assertTs = (rawTs: string, toleranceSeconds: number, nowMs: number): void => {
  const ts = Number(rawTs);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1_000 - ts) > toleranceSeconds) {
    throw createCapcliError("E_PERMIT_INVALID", "webhook timestamp outside tolerance", "caller");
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
  let cur: JcsValue = obj;
  for (const seg of pathExpr.replace(/^\$\./, "").split(".")) {
    if (seg === "__proto__" || !isJcsObject(cur) || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg] ?? null;
  }
  return cur;
};
const coerceKey = (val: JcsValue | undefined): string | undefined =>
  typeof val === "string" && val.length > 0 ? val : typeof val === "number" && Number.isFinite(val) ? String(val) : undefined;

export function buildWebhookSignaturePayloadCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
): string {
  if (scheme === "hmac_sha256") return rawBody;
  if (scheme === "stripe_v1") {
    const { ts } = stripeParts(hdr(headers, "stripe-signature"));
    if (ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing stripe timestamp", "caller");
    return `${ts}.${rawBody}`;
  }
  if (scheme === "rfc_standard") {
    const id = hdr(headers, "webhook-id");
    const ts = hdr(headers, "webhook-timestamp");
    if (id.length === 0 || ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing standard webhook headers", "caller");
    return `${id}.${ts}.${rawBody}`;
  }
  const ts = hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp");
  if (ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing ed25519 timestamp", "caller");
  return `${ts}.${rawBody}`;
}

export function extractWebhookFieldsCore(
  rawBody: string,
  scopeKey?: string,
  scopeKeyFrom?: string,
  partitionKeyFrom?: string,
  payloadMap?: Readonly<Record<string, string>>,
): { readonly scopeKey: string; readonly partitionKey?: string | undefined; readonly payload: JcsObject } {
  const parsed = parseJcs(rawBody);
  if (!isJcsObject(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "webhook body must be JSON object", "caller");
  const resolvedScope = scopeKey ?? (scopeKeyFrom !== undefined ? coerceKey(getPath(parsed, scopeKeyFrom)) : undefined) ?? "";
  const partitionKey = partitionKeyFrom !== undefined ? coerceKey(getPath(parsed, partitionKeyFrom)) : undefined;
  const payload: JcsObject =
    payloadMap !== undefined
      ? Object.fromEntries(Object.entries(payloadMap).map(([outK, srcPath]) => [outK, getPath(parsed, srcPath) ?? null]))
      : parsed;
  return { scopeKey: resolvedScope, ...(partitionKey !== undefined ? { partitionKey } : {}), payload };
}

export function assertWebhookSignatureCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  signedPayload: string,
  secrets: readonly string[],
  toleranceSeconds: number,
  nowMs: number,
  deps: WebhookCryptoDeps,
): void {
  if (secrets.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing webhook secret", "caller");
  const eq = deps.timingSafeEqBuf;
  const ok = (() => {
    if (scheme === "hmac_sha256") {
      const given = (hdr(headers, "x-hub-signature-256") || hdr(headers, "x-signature") || hdr(headers, "webhook-signature"))
        .replace(/^sha256=/i, "")
        .toLowerCase();
      if (given.length === 0) return false;
      const givenBytes = deps.decodeHex(given);
      return secrets.some((s) => eq(deps.hmacSha256Bytes(utf8Bytes(s), signedPayload), givenBytes));
    }
    if (scheme === "stripe_v1") {
      const { ts, v1s } = stripeParts(hdr(headers, "stripe-signature"));
      assertTs(ts, toleranceSeconds, nowMs);
      return secrets.some((s) => {
        const exp = utf8Bytes(deps.hmacSha256Hex(s, signedPayload));
        return v1s.some((v) => eq(exp, utf8Bytes(v.toLowerCase())));
      });
    }
    if (scheme === "rfc_standard") {
      assertTs(hdr(headers, "webhook-timestamp"), toleranceSeconds, nowMs);
      const sigs = hdr(headers, "webhook-signature")
        .split(/\s+/)
        .filter((p) => p.startsWith("v1,"))
        .map((p) => p.slice(3));
      if (sigs.length === 0) return false;
      return secrets.some((s) => {
        const key = deps.decodeBase64(s.replace(/^whsec_/, ""));
        const exp = deps.hmacSha256Bytes(key, signedPayload);
        return sigs.some((sig) => eq(exp, deps.decodeBase64(sig)));
      });
    }
    assertTs(hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp"), toleranceSeconds, nowMs);
    const rawSig = hdr(headers, "x-signature-ed25519") || hdr(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBytes = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? deps.decodeHex(rawSig) : deps.decodeBase64(rawSig);
    return secrets.some((pub) => deps.verifyEd25519(pub, signedPayload, sigBytes));
  })();
  if (!ok) throw createCapcliError("E_PERMIT_INVALID", "invalid webhook signature", "caller");
}

export function formatWebhookTargetCore(baseTarget: string, partitionKey?: string): string {
  if (partitionKey === undefined || partitionKey.length === 0) return baseTarget;
  const p = parseSignalTarget(baseTarget);
  return p.kind === "cell" && p.partitionKey === undefined ? `${p.cellId}:${partitionKey}.${p.msgName}` : baseTarget;
}
