import type { Int } from "@capcli/protocol";
import { hasCtrlChar } from "@capcli/protocol";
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

export function isValidBuyerEmail(value: string): boolean {
  const at = value.indexOf("@");
  return (
    value.length <= 254 && !hasCtrlChar(value) && !/\s/.test(value) && at > 0 && at === value.lastIndexOf("@") && at < value.length - 1
  );
}

export function isValidCheckoutBuyer(accountId: string, email: string, taxRef: string): boolean {
  return ID_RE.test(accountId) && isValidBuyerEmail(email) && taxRef.length > 0 && !hasCtrlChar(taxRef);
}

export function isValidMerchantSplits(merchants: readonly MerchantShareInput[]): boolean {
  const seen = new Set<string>();
  let total = 0;
  for (const { merchant_id, bps } of merchants) {
    if (seen.has(merchant_id) || !ID_RE.test(merchant_id) || !Number.isSafeInteger(bps) || bps <= 0 || bps > MAX_BPS) return false;
    seen.add(merchant_id);
    total += bps;
  }
  return merchants.length > 0 && total === MAX_BPS;
}

export function computePlatformSplits(grossCents: Int, merchants: readonly MerchantShareInput[], feeBps: Int = int(500)): ComputedSplit[] {
  if (
    ![grossCents, feeBps].every(Number.isSafeInteger) ||
    grossCents <= 0 ||
    feeBps < 0 ||
    feeBps > MAX_BPS ||
    !isValidMerchantSplits(merchants)
  )
    return [];
  const netPool = Math.floor((grossCents * (MAX_BPS - feeBps)) / MAX_BPS);
  let allocated = 0;
  return merchants.map(({ merchant_id, bps }, idx) => {
    const share = idx + 1 === merchants.length ? netPool - allocated : Math.floor((netPool * bps) / MAX_BPS);
    allocated += share;
    return { merchant_id, share_cents: int(share), fee_bps: feeBps };
  });
}
