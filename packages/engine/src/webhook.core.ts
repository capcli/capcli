import { createHmac, timingSafeEqual, verify } from "node:crypto";
import {
  type JcsObject,
  type JcsValue,
  type PrometheusSnapshot,
  type WebhookScheme,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";

const hdr = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};
const safeEq = (a: Buffer, b: Buffer): boolean => a.byteLength === b.byteLength && timingSafeEqual(a, b);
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

export const formatMetricsPrometheusCore = (metrics: PrometheusSnapshot): string =>
  `${[
    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantined_cells}`,
    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlq_depth}`,
    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguous_io}`,
    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.wal_bytes}`,
    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.free_disk_pct}`,
    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secret_leaks}`,
  ].join("\n")}\n`;

export function assertWebhookSignatureCore(
  scheme: WebhookScheme,
  headers: Readonly<Record<string, string>>,
  signedPayload: string,
  secrets: readonly string[],
  toleranceSeconds: number,
  nowMs: number,
): void {
  if (secrets.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing webhook secret", "caller");
  const ok = (() => {
    if (scheme === "hmac_sha256") {
      const given = (hdr(headers, "x-hub-signature-256") || hdr(headers, "x-signature") || hdr(headers, "webhook-signature")).replace(
        /^sha256=/i,
        "",
      );
      if (given.length === 0) return false;
      const gBuf = Buffer.from(given, "utf8");
      return secrets.some((s) => safeEq(Buffer.from(hmacSha256Hex(s, signedPayload), "utf8"), gBuf));
    }
    if (scheme === "stripe_v1") {
      const { ts, v1s } = stripeParts(hdr(headers, "stripe-signature"));
      assertTs(ts, toleranceSeconds, nowMs);
      return secrets.some((s) => {
        const exp = Buffer.from(hmacSha256Hex(s, signedPayload), "utf8");
        return v1s.some((v) => safeEq(exp, Buffer.from(v, "utf8")));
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
        const key = Buffer.from(s.replace(/^whsec_/, ""), "base64");
        const exp = createHmac("sha256", key).update(signedPayload, "utf8").digest();
        return sigs.some((sig) => safeEq(exp, Buffer.from(sig, "base64")));
      });
    }
    assertTs(hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp"), toleranceSeconds, nowMs);
    const rawSig = hdr(headers, "x-signature-ed25519") || hdr(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBuf = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? Buffer.from(rawSig, "hex") : Buffer.from(rawSig, "base64");
    const data = Buffer.from(signedPayload, "utf8");
    return secrets.some((pub) => {
      try {
        return verify(null, data, pub, sigBuf);
      } catch {
        return false;
      }
    });
  })();
  if (!ok) throw createCapcliError("E_PERMIT_INVALID", "invalid webhook signature", "caller");
}

export function formatWebhookTargetCore(baseTarget: string, partitionKey?: string): string {
  if (partitionKey === undefined || partitionKey.length === 0) return baseTarget;
  const p = parseSignalTarget(baseTarget);
  return p.kind === "cell" && p.partitionKey === undefined ? `${p.cellId}:${partitionKey}.${p.msgName}` : baseTarget;
}
