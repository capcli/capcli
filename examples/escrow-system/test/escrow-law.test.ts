import { describe, expect, test } from "bun:test";
import type { CellAwaitIoOptions, CellAwaitSendOptions, CellSendOptions, Effect, Int, JcsObject, JcsValue } from "@capcli/protocol";
import { type ContractSendMap, int } from "@capcli/sdk";
import {
  type EscrowOrderCtx,
  type EscrowOrderState,
  type EscrowSelfMsg,
  fraudFlaggedEffects,
  readBuyerRisk,
  readRiskPolicy,
} from "../cells/escrow_order/src/logic.core.js";
import { computePlatformSplits, isValidBuyerEmail, isValidMerchantSplits } from "../lib/escrow_math.core.js";

const jcsValue = (value: unknown): JcsValue => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number is not a JCS value");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => jcsValue(item));
  if (typeof value === "object") {
    const entries: [string, JcsValue][] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) entries.push([key, jcsValue(entry)]);
    }
    const object: JcsObject = Object.fromEntries(entries);
    return object;
  }
  throw new Error(`value of type ${typeof value} is not a JCS value`);
};

const fraudCtx = (partition_key: string): EscrowOrderCtx => {
  const corr_id = "corr_law_test";
  const ts = 0;
  const logs: string[] = [];
  let uuidSeq = 0;
  const nonEmpty = (value: string, label: string): string => {
    if (value.length === 0) throw new Error(`${label} must be non-empty`);
    return value;
  };
  const routeSelf = (target: string): string =>
    partition_key.length > 0 && target.startsWith("escrow_order.")
      ? `escrow_order:${partition_key}.${target.slice("escrow_order.".length)}`
      : target;
  const makeSend = (target: string, payload: unknown, opts?: CellSendOptions): Effect => {
    let resolved = target;
    if (opts?.partition_key !== undefined) {
      const dot = target.indexOf(".");
      const cellId = dot === -1 ? target : target.slice(0, dot);
      const msgName = dot === -1 ? "" : target.slice(dot + 1);
      if (cellId === "topic" || cellId.includes(":") || msgName.length === 0 || msgName.includes(".")) {
        throw new Error(`invalid partition_key override for ${target}`);
      }
      resolved = `${cellId}:${nonEmpty(opts.partition_key, "send partition_key")}.${msgName}`;
    }
    if (opts?.deliver_at !== undefined && !Number.isFinite(opts.deliver_at)) throw new Error("deliver_at must be finite");
    return {
      kind: "Send",
      target: resolved,
      payload: jcsValue(payload),
      ...(opts?.deliver_at !== undefined ? { deliver_at: opts.deliver_at } : {}),
      ...(opts?.reply_to !== undefined ? { reply_to: routeSelf(opts.reply_to) } : {}),
      ...(opts?.cancel_key !== undefined ? { cancel_key: nonEmpty(opts.cancel_key, "cancel_key") } : {}),
      ...(opts?.dedup_key !== undefined ? { dedup_key: nonEmpty(opts.dedup_key, "dedup_key") } : {}),
      ...(opts?.precondition !== undefined ? { precondition: opts.precondition } : {}),
    };
  };
  const makeCancel = (match_kind: "cancel_key" | "corr_id", match_value: string): Effect => ({
    kind: "Cancel",
    match_kind,
    match_value: nonEmpty(match_value, match_kind),
  });
  const makeIo = (resource_id: string, op: string, request: unknown, reply_to: string): Effect => ({
    kind: "Io",
    resource_id: nonEmpty(resource_id, "resource_id"),
    op: nonEmpty(op, "io op"),
    request: jcsValue(request),
    reply_to: routeSelf(reply_to),
  });
  const makeAwaitTimeout = (slot: string, delay_ms: number, on_timeout: string, payload: unknown): readonly Effect[] => {
    if (!Number.isFinite(delay_ms) || delay_ms < 0) throw new Error("timeout delay_ms must be >= 0");
    return [makeCancel("cancel_key", slot), makeSend(routeSelf(on_timeout), payload, { deliver_at: ts + delay_ms, cancel_key: slot })];
  };
  const withTimeout = (
    first: Effect,
    opts: CellAwaitIoOptions<`escrow_order.${EscrowSelfMsg}`> | CellAwaitSendOptions<`escrow_order.${EscrowSelfMsg}`>,
  ): readonly Effect[] => [
    first,
    ...(opts.timeout_slot !== undefined ? makeAwaitTimeout(opts.timeout_slot, opts.timeout_ms, opts.on_timeout, opts.timeout_payload) : []),
  ];
  return {
    ts,
    scope_key: "tenant_acme",
    taint: "clean",
    corr_id,
    epoch: 0,
    partition_key,
    uuid: () => {
      const seq = uuidSeq;
      uuidSeq += 1;
      return `00000000-0000-5000-8000-${String(seq).padStart(12, "0")}`;
    },
    log: (message: string) => {
      logs.push(String(message));
    },
    self: <TMsg extends EscrowSelfMsg>(msg: TMsg): `escrow_order.${TMsg}` => `escrow_order.${msg}`,
    mutate: (nextState: EscrowOrderState): Effect => ({ kind: "Mutate", mode: "set", next_state: jcsValue(nextState) }),
    delete: (): Effect => ({ kind: "Mutate", mode: "delete" }),
    send: <TTarget extends keyof ContractSendMap & string>(
      target: TTarget,
      payload: ContractSendMap[TTarget],
      opts?: CellSendOptions,
    ): Effect => makeSend(target, payload, opts),
    cancel: (cancel_key: string): Effect => makeCancel("cancel_key", cancel_key),
    cancelSelfCorr: (cancel_corr_id?: string): Effect => makeCancel("corr_id", cancel_corr_id ?? corr_id),
    io: (resource_id, op, request, reply_to) => makeIo(resource_id, op, request, reply_to),
    fail: (reason: string): Effect => ({ kind: "Fail", terminal_reason: nonEmpty(reason, "fail reason") }),
    awaitIo: (resource_id, op, request, opts) => withTimeout(makeIo(resource_id, op, request, opts.reply_to), opts),
    awaitSend: <TTarget extends keyof ContractSendMap & string, TTimeoutMsg extends EscrowSelfMsg = EscrowSelfMsg>(
      target: TTarget,
      payload: ContractSendMap[TTarget],
      opts: CellAwaitSendOptions<
        `escrow_order.${EscrowSelfMsg}`,
        `escrow_order.${TTimeoutMsg}`,
        ContractSendMap[`escrow_order.${TTimeoutMsg}`]
      >,
    ): readonly Effect[] => withTimeout(makeSend(target, payload, opts), opts),
    awaitTimeout: <TTimeoutMsg extends EscrowSelfMsg>(
      slot: string,
      delay_ms: number,
      on_timeout: `escrow_order.${TTimeoutMsg}`,
      payload: ContractSendMap[`escrow_order.${TTimeoutMsg}`],
    ): readonly Effect[] => makeAwaitTimeout(slot, delay_ms, on_timeout, payload),
  };
};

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

describe("view row decoding", () => {
  test("extra view columns are ignored and malformed rows throw instead of reading as absent", () => {
    expect(readBuyerRisk({ account_id: "a1", blocked: 1, manual_review: 0, tier: "vip", row_epoch: 3 })).toEqual({
      account_id: "a1",
      blocked: true,
      manual_review: false,
    });
    expect(() => readBuyerRisk({ account_id: "a1", blocked: "1", manual_review: 0 })).toThrow(/malformed buyer_risk_profile row: blocked/);
    expect(() => readBuyerRisk({ account_id: 7, blocked: 0, manual_review: 0 })).toThrow(/malformed buyer_risk_profile row: account_id/);
    expect(() => readBuyerRisk({ account_id: "a1", blocked: 2, manual_review: 0 })).toThrow(/malformed buyer_risk_profile row: blocked/);
    expect(readBuyerRisk(undefined)).toBeUndefined();
    expect(readRiskPolicy({ policy_key: "current", high_value_cents: 50000, freeze_captures: 1, row_epoch: 2 })).toEqual({
      high_value_cents: 50000,
      freeze_captures: true,
    });
    expect(() => readRiskPolicy({ high_value_cents: Number.NaN, freeze_captures: 0 })).toThrow(
      /malformed risk_policy_current row: high_value_cents/,
    );
    expect(() => readRiskPolicy({ high_value_cents: -1, freeze_captures: 0 })).toThrow(/malformed risk_policy_current row/);
    expect(() => readRiskPolicy({ high_value_cents: 1.5, freeze_captures: 0 })).toThrow(/malformed risk_policy_current row/);
    expect(() => readRiskPolicy({ freeze_captures: 0 })).toThrow(/malformed risk_policy_current row: high_value_cents/);
    expect(readRiskPolicy(undefined)).toBeUndefined();
  });
});
