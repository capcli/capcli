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

export function isValidMerchantSplits(merchants: readonly MerchantShareInput[]): boolean {
  if (merchants.length === 0) return false;
  let total = 0;
  for (const m of merchants) {
    if (!Number.isSafeInteger(m.bps) || m.bps < 0) return false;
    total += m.bps;
  }
  return total === 10_000;
}

export function computePlatformSplits(grossCents: number, merchants: readonly MerchantShareInput[], feeBps = 500): ComputedSplit[] {
  if (!Number.isSafeInteger(grossCents) || grossCents <= 0 || !isValidMerchantSplits(merchants)) return [];
  const netPool = Math.floor((grossCents * (10_000 - feeBps)) / 10_000);
  const out: ComputedSplit[] = [];
  let allocated = 0;
  for (let idx = 0; idx < merchants.length; idx++) {
    const m = merchants[idx];
    if (!m) continue;
    const netBps = Math.max(0, m.bps - Math.floor((feeBps * m.bps) / 10_000));
    const share = idx === merchants.length - 1 ? Math.max(0, netPool - allocated) : Math.floor((grossCents * netBps) / 10_000);
    allocated += share;
    out.push({ merchant_id: m.merchant_id, share_cents: int(share), fee_bps: int(feeBps) });
  }
  return out;
}

export function isValidWebhookReplayWindow(hookTs: number, nowTs: number, maxDrift = 300_000): boolean {
  return Math.abs(nowTs - hookTs) <= maxDrift;
}
