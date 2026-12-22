import type { Int } from "@capcli/protocol";
import { int } from "@capcli/sdk";

export interface MerchantShareInput {
  merchant_id: string;
  bps: Int;
}

export interface ComputedSplit {
  merchant_id: string;
  share_cents: Int;
  fee_bps: Int;
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_BPS = 10_000;
const DEFAULT_FEE_BPS: Int = int(500);

const hasCtrlChar = (value: string): boolean =>
  [...value].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  });

export function isValidBuyerEmail(value: string): boolean {
  if (value.length > 254 || hasCtrlChar(value) || /\s/.test(value)) return false;
  const parts = value.split("@");
  return parts.length === 2 && parts[0] !== "" && parts[1] !== "";
}

export function isValidCheckoutBuyer(accountId: string, email: string, taxRef: string): boolean {
  return ID_RE.test(accountId) && isValidBuyerEmail(email) && taxRef.length > 0 && !hasCtrlChar(taxRef);
}

export function isValidMerchantSplits(merchants: readonly MerchantShareInput[]): boolean {
  return (
    merchants.length > 0 &&
    new Set(merchants.map((m) => m.merchant_id)).size === merchants.length &&
    merchants.every((m) => ID_RE.test(m.merchant_id) && Number.isSafeInteger(m.bps) && m.bps > 0 && m.bps <= MAX_BPS) &&
    merchants.reduce((total, m) => total + m.bps, 0) === MAX_BPS
  );
}

export function isValidWebhookReplayWindow(webhookTsMs: number, currentTsMs: number, maxDriftMs = 300_000): boolean {
  return Math.abs(currentTsMs - webhookTsMs) <= maxDriftMs;
}

export function computePlatformSplits(
  grossCents: Int,
  merchants: readonly MerchantShareInput[],
  feeBps: Int = DEFAULT_FEE_BPS,
): ComputedSplit[] {
  if (
    !Number.isSafeInteger(grossCents) ||
    grossCents <= 0 ||
    !Number.isSafeInteger(feeBps) ||
    feeBps < 0 ||
    feeBps > MAX_BPS ||
    !isValidMerchantSplits(merchants)
  )
    return [];
  const netPool = Math.floor((grossCents * (MAX_BPS - feeBps)) / MAX_BPS);
  let allocated = 0;
  return merchants.map((m, idx) => {
    const share = idx + 1 === merchants.length ? netPool - allocated : Math.floor((netPool * m.bps) / MAX_BPS);
    allocated += share;
    return { merchant_id: m.merchant_id, share_cents: int(share), fee_bps: feeBps };
  });
}
