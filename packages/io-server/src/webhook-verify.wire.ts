import { DiagCode, type WebhookScheme, createCapcliError, utf8Bytes } from "@capcli/protocol";
import { stripeSignaturePartsCore, webhookHeaderCore } from "./webhook-parse.core.js";

export interface WebhookCryptoDeps {
  readonly hmacSha256Hex: (key: string, message: string) => string;
  readonly hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array;
  readonly timingSafeEqBuf: (a: Uint8Array, b: Uint8Array) => boolean;
  readonly decodeBase64: (encoded: string) => Uint8Array;
  readonly decodeHex: (encoded: string) => Uint8Array;
  readonly verify_ed25519_sig: (publicKey: string, signedPayload: string, signature: Uint8Array) => Promise<boolean>;
}

const assertTs = (rawTs: string, toleranceSeconds: number, nowMs: number): void => {
  const ts = Number(rawTs);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1_000 - ts) > toleranceSeconds) {
    throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "webhook timestamp outside tolerance", culprit: "caller" });
  }
};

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
  hmac_sha256: ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    assertTs(webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp"), tol, now);
    const given = (
      webhookHeaderCore(headers, "x-hub-signature-256") ||
      webhookHeaderCore(headers, "x-signature") ||
      webhookHeaderCore(headers, "webhook-signature")
    )
      .replace(/^sha256=/i, "")
      .toLowerCase();
    if (given.length === 0) return false;
    const givenBytes = deps.decodeHex(given);
    return secrets.some((s) => deps.timingSafeEqBuf(deps.hmacSha256Bytes(utf8Bytes(s), signedPayload), givenBytes));
  },
  stripe_v1: ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    const { ts, v1s } = stripeSignaturePartsCore(webhookHeaderCore(headers, "stripe-signature"));
    assertTs(ts, tol, now);
    return secrets.some((s) => {
      const exp = utf8Bytes(deps.hmacSha256Hex(s, signedPayload));
      return v1s.some((v) => deps.timingSafeEqBuf(exp, utf8Bytes(v.toLowerCase())));
    });
  },
  rfc_standard: ({ headers, signedPayload, secrets, toleranceSeconds: tol, nowMs: now, deps }) => {
    assertTs(webhookHeaderCore(headers, "webhook-timestamp"), tol, now);
    const sigs = webhookHeaderCore(headers, "webhook-signature")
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
    assertTs(webhookHeaderCore(headers, "x-signature-timestamp") || webhookHeaderCore(headers, "webhook-timestamp"), tol, now);
    const rawSig = webhookHeaderCore(headers, "x-signature-ed25519") || webhookHeaderCore(headers, "webhook-signature");
    if (rawSig.length === 0) return false;
    const sigBytes = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? deps.decodeHex(rawSig) : deps.decodeBase64(rawSig);
    for (const pub of secrets) if (await deps.verify_ed25519_sig(pub, signedPayload, sigBytes)) return true;
    return false;
  },
};

export async function assertWebhookSignature(input: WebhookVerifyInput & { readonly scheme: WebhookScheme }): Promise<void> {
  const { scheme, headers, signedPayload, secrets, toleranceSeconds, nowMs, deps } = input;
  if (secrets.length === 0)
    throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "missing webhook secret", culprit: "caller" });
  const ok = await SCHEME_VERIFIERS[scheme]({ headers, signedPayload, secrets, toleranceSeconds, nowMs, deps });
  if (!ok) throw createCapcliError({ code: DiagCode.E_PERMIT_INVALID, remedy: "invalid webhook signature", culprit: "caller" });
}
