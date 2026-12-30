import {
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
} from "@capcli/protocol";

export const webhookHeaderCore = (headers: Readonly<Record<string, string>>, key: string): string => {
  const low = key.toLowerCase();
  for (const [k, v] of objectEntries(headers)) if (k.toLowerCase() === low) return v;
  return "";
};

export const stripeSignaturePartsCore = (sigHdr: string): { readonly ts: string; readonly v1s: readonly string[] } => {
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
  if (scheme === "hmac_sha256") {
    const ts = webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp");
    if (ts.length === 0) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing hmac timestamp", culprit: "caller" });
    return `${ts}.${rawBody}`;
  }
  if (scheme === "stripe_v1") {
    const { ts } = stripeSignaturePartsCore(webhookHeaderCore(headers, "stripe-signature"));
    if (ts.length === 0)
      throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing stripe timestamp", culprit: "caller" });
    return `${ts}.${rawBody}`;
  }
  if (scheme === "rfc_standard") {
    const id = webhookHeaderCore(headers, "webhook-id");
    const ts = webhookHeaderCore(headers, "webhook-timestamp");
    if (id.length === 0 || ts.length === 0)
      throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing standard webhook headers", culprit: "caller" });
    return `${id}.${ts}.${rawBody}`;
  }
  const ts = webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp");
  if (ts.length === 0) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing ed25519 timestamp", culprit: "caller" });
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

export function isWebhookJsonContentTypeCore(headers: Readonly<Record<string, string>>): boolean {
  const contentType = webhookHeaderCore(headers, "content-type").split(";")[0]?.trim().toLowerCase() ?? "";
  return contentType === "application/json" || contentType.endsWith("+json");
}

export function deriveWebhookDedupKeyCore(
  resourceId: string,
  headers: Readonly<Record<string, string>>,
  rawBody: string,
  sha256Hex: (text: string) => string,
  scheme?: WebhookScheme,
): string {
  const headerEventId = scheme === "rfc_standard" ? webhookHeaderCore(headers, "webhook-id").trim() : "";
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
