export interface MerchantShareInput {
  merchant_id: string;
  bps: number;
}

export interface ComputedSplit {
  merchant_id: string;
  share_cents: number;
  fee_bps: number;
}

export function computePlatformSplits(grossCents: number, merchants: readonly MerchantShareInput[], feeBps = 500): ComputedSplit[] {
  if (grossCents <= 0 || merchants.length === 0) return [];
  let allocated = 0;
  return merchants.map((m, idx) => {
    const netBps = Math.max(0, m.bps - Math.floor((feeBps * m.bps) / 10_000));
    const isLast = idx === merchants.length - 1;
    const share = isLast
      ? Math.max(0, Math.floor((grossCents * (10_000 - feeBps)) / 10_000) - allocated)
      : Math.floor((grossCents * netBps) / 10_000);
    allocated += share;
    return { merchant_id: m.merchant_id, share_cents: share, fee_bps: feeBps };
  });
}

export function isValidWebhookReplayWindow(hookTs: number, nowTs: number, expId: string, actId: string, maxDrift = 300_000): boolean {
  if (!expId || expId !== actId) return false;
  return Math.abs(nowTs - hookTs) <= maxDrift;
}
