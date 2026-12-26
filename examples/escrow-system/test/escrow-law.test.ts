import { describe, expect, test } from "bun:test";
import type { Effect, Int } from "@capcli/protocol";
import { int } from "@capcli/sdk";
import {
  type EscrowBaseCtx,
  type EscrowOrderState,
  type EscrowSelfMsg,
  fraudFlaggedEffects,
} from "../cells/escrow_order/src/logic.core.js";
import { computePlatformSplits, isValidBuyerEmail, isValidMerchantSplits } from "../lib/escrow_math.core.js";

const fraudCtx = (partitionKey: string): EscrowBaseCtx => ({
  partitionKey,
  corrId: "corr_law_test",
  ts: 0,
  fail: (reason: string): Effect => ({ kind: "Fail", terminal_reason: reason }),
  cancelSelfCorr: (corrId?: string): Effect => ({ kind: "Cancel", match_kind: "corr_id", match_value: corrId ?? "" }),
  mutate: (next: EscrowOrderState): Effect => ({ kind: "Mutate", mode: "set", next_state: { status: next.status } }),
  self: <TMsg extends EscrowSelfMsg>(msg: TMsg): `escrow_order.${TMsg}` => `escrow_order.${msg}`,
  send: (
    target: "ledger.commit" | "ledger.release" | "ledger.refund" | "topic.escrow_event",
    payload: { readonly order_id: string; readonly settled_cents?: Int } | { readonly account_id: string; readonly kind: string },
  ): Effect => ({
    kind: "Send",
    target,
    payload: { ...payload },
  }),
  io: (
    resourceId: "stripe",
    op: "cancel_intent" | "refund",
    request: { id: string } | { payment_intent: string },
    replyTo: "escrow_order.stripe_terminal_reply",
  ): Effect => ({
    kind: "Io",
    resource_id: resourceId,
    op,
    request: { ...request },
    reply_to: replyTo,
  }),
});

const orderState = (status: EscrowOrderState["status"]): EscrowOrderState => ({
  status,
  buyer: { account_id: "acct_1", email: "alice@acme.io", tax_ref: "TX-1" },
  escrow: {
    psp_intent_id: "pi_1",
    currency: "USD",
    gross_cents: int(25_000),
    splits: [{ merchant_id: "m_1", share_cents: int(23_750), fee_bps: int(500) }],
    receipt_blob: null,
  },
  approval_gate: null,
  meta: { last_corr_id: "corr_1", turn_seq: int(3) },
});

describe("fraud guard", () => {
  test("ghost order dead-letters with unknown_order", () => {
    expect(fraudFlaggedEffects(fraudCtx("ord_ghost"), null, "ord_ghost")).toEqual([{ kind: "Fail", terminal_reason: "unknown_order" }]);
  });
  test("double fraud on disputed order is a typed rejection", () => {
    expect(fraudFlaggedEffects(fraudCtx("ord_1"), orderState("disputed"), "ord_1")).toEqual([
      { kind: "Fail", terminal_reason: "already_disputed" },
    ]);
  });
  test("fraud on failed order is a typed rejection", () => {
    expect(fraudFlaggedEffects(fraudCtx("ord_1"), orderState("failed"), "ord_1")).toEqual([
      { kind: "Fail", terminal_reason: "invalid_fraud_state" },
    ]);
  });
  test("fraud on captured order disputes with refund and ledger refund", () => {
    const effects = fraudFlaggedEffects(fraudCtx("ord_1"), orderState("captured"), "ord_1");
    expect(effects.map((e) => e.kind)).toEqual(["Cancel", "Mutate", "Io", "Send"]);
  });
  test("fraud on awaiting_payment order disputes with cancel and ledger release", () => {
    const effects = fraudFlaggedEffects(fraudCtx("ord_1"), orderState("awaiting_payment"), "ord_1");
    expect(effects.map((e) => e.kind)).toEqual(["Cancel", "Mutate", "Io", "Send"]);
    const send = effects[3];
    expect(send?.kind === "Send" ? send.target : "").toBe("ledger.release");
  });
});

describe("merchant splits and rounding law", () => {
  test("empty, duplicate, zero-bps, and control-char merchants are rejected", () => {
    expect(isValidMerchantSplits([{ merchant_id: "", bps: int(10_000) }])).toBe(false);
    expect(
      isValidMerchantSplits([
        { merchant_id: "m_1", bps: int(5_000) },
        { merchant_id: "m_1", bps: int(5_000) },
      ]),
    ).toBe(false);
    expect(
      isValidMerchantSplits([
        { merchant_id: "m_1", bps: int(0) },
        { merchant_id: "m_2", bps: int(10_000) },
      ]),
    ).toBe(false);
    expect(isValidMerchantSplits([{ merchant_id: "m\u00001", bps: int(10_000) }])).toBe(false);
    expect(isValidMerchantSplits([{ merchant_id: "m_1", bps: int(10_000) }])).toBe(true);
  });
  test("buyer email rejects NUL, bidi override, whitespace, and missing parts", () => {
    expect(isValidBuyerEmail("alice@acme.io")).toBe(true);
    expect(isValidBuyerEmail("legacy@invalid")).toBe(true);
    expect(isValidBuyerEmail("alice\u0000@acme.io")).toBe(false);
    expect(isValidBuyerEmail("alice\u202e@acme.io")).toBe(false);
    expect(isValidBuyerEmail("alice @acme.io")).toBe(false);
    expect(isValidBuyerEmail("alice@")).toBe(false);
    expect(isValidBuyerEmail("@acme.io")).toBe(false);
  });
  test("splits plus fee conserve gross across values and merchant shapes", () => {
    const shapes: readonly (readonly { merchant_id: string; bps: Int }[])[] = [
      [{ merchant_id: "m_1", bps: int(10_000) }],
      [
        { merchant_id: "m_1", bps: int(3_333) },
        { merchant_id: "m_2", bps: int(3_333) },
        { merchant_id: "m_3", bps: int(3_334) },
      ],
      [
        { merchant_id: "m_1", bps: int(1) },
        { merchant_id: "m_2", bps: int(9_999) },
      ],
    ];
    for (const gross of [1, 2, 3, 99, 100, 101, 10_001, 25_000, 150_000, 999_999]) {
      for (const merchants of shapes) {
        const splits = computePlatformSplits(int(gross), merchants);
        const shareSum = splits.reduce((sum, s) => sum + s.share_cents, 0);
        const fee = gross - shareSum;
        expect(shareSum).toBe(Math.floor((gross * 9_500) / 10_000));
        expect(shareSum + fee).toBe(gross);
        expect(fee).toBe(gross - Math.floor((gross * 9_500) / 10_000));
        for (const split of splits) expect(split.share_cents).toBeGreaterThanOrEqual(0);
      }
    }
    expect(computePlatformSplits(int(101), [{ merchant_id: "m_1", bps: int(10_000) }])[0]?.share_cents).toBe(int(95));
    expect(computePlatformSplits(int(1), [{ merchant_id: "m_1", bps: int(10_000) }])[0]?.share_cents).toBe(int(0));
  });
});
