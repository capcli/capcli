**`x = 3` parts** (strictly scoped to files in context; `packages/{protocol,sdk,engine,governance}` aren't pasted, so zero fabricated diffs for unseen files—Part 3 ends with the exact contract checklist for that upstream PR):

* **Part 1/3 (below):** Config, math, SQL view, Slack resource, sibling cells (`tsconfig.json`, `lib/escrow_math.ts`, `views/escrow_queue.sql`, `resources/slack.ts`, `cells/{buyer_profile,risk_policy,ledger}.ts`).
* **Part 2/3:** `cells/escrow_order/**` (kills `unknown`, `JcsValue` bags, 5 duplicate `ctx` interfaces, `tr`/`pr` widening, `.map()` builder spread, `"view:*"`, stale `last_corr_id`, unbranded fixtures) + `scenarios/escrow_e2e.ts`.
* **Part 3/3:** `docs/capcli.{architecture,demo}.md` drift sync + upstream `packages/*` root-cause patch checklist.

Note: zero comments, zero `any`/`unknown`/`!`/`as` casts. `isolatedDeclarations` intentionally stays out of user `tsconfig.json` (`cell().build()` destructured exports fail TS9007/9010); it belongs in `packages/*/tsconfig.base.json`.

---

```diff
--- a/examples/escrow-system/tsconfig.json
+++ b/examples/escrow-system/tsconfig.json
@@ -5,6 +5,7 @@
     "moduleResolution": "bundler",
     "strict": true,
     "exactOptionalPropertyTypes": true,
+    "noUncheckedIndexedAccess": true,
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
```

```diff
--- a/examples/escrow-system/lib/escrow_math.ts
+++ b/examples/escrow-system/lib/escrow_math.ts
@@ -13,6 +13,8 @@ export interface ComputedSplit {
 }
 
 const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
+const MAX_BPS = 10_000;
+const DEFAULT_FEE_BPS: Int = int(500);
 
 const hasCtrlChar = (value: string): boolean =>
   [...value].some((ch) => {
@@ -34,17 +36,24 @@ export function isValidMerchantSplits(merchants: readonly MerchantShareInput[]):
   return (
     merchants.length > 0 &&
     new Set(merchants.map((m) => m.merchant_id)).size === merchants.length &&
-    merchants.every((m) => ID_RE.test(m.merchant_id) && Number.isSafeInteger(m.bps) && m.bps > 0 && m.bps <= 10_000) &&
-    merchants.reduce((total, m) => total + m.bps, 0) === 10_000
+    merchants.every((m) => ID_RE.test(m.merchant_id) && Number.isSafeInteger(m.bps) && m.bps > 0 && m.bps <= MAX_BPS) &&
+    merchants.reduce((total, m) => total + m.bps, 0) === MAX_BPS
   );
 }
 
-export function computePlatformSplits(grossCents: number, merchants: readonly MerchantShareInput[], feeBps = 500): ComputedSplit[] {
-  if (!Number.isSafeInteger(grossCents) || grossCents <= 0 || !isValidMerchantSplits(merchants)) return [];
-  const netPool = Math.floor((grossCents * (10_000 - feeBps)) / 10_000);
+export function isValidWebhookReplayWindow(webhookTsMs: number, currentTsMs: number, maxDriftMs = 300_000): boolean {
+  return Math.abs(currentTsMs - webhookTsMs) <= maxDriftMs;
+}
+
+export function computePlatformSplits(
+  grossCents: Int,
+  merchants: readonly MerchantShareInput[],
+  feeBps: Int = DEFAULT_FEE_BPS,
+): ComputedSplit[] {
+  if (!Number.isSafeInteger(grossCents) || grossCents <= 0 || !Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > MAX_BPS || !isValidMerchantSplits(merchants))
+    return [];
+  const netPool = Math.floor((grossCents * (MAX_BPS - feeBps)) / MAX_BPS);
   let allocated = 0;
   return merchants.map((m, idx) => {
-    const share = idx + 1 === merchants.length ? netPool - allocated : Math.floor((netPool * m.bps) / 10_000);
+    const share = idx + 1 === merchants.length ? netPool - allocated : Math.floor((netPool * m.bps) / MAX_BPS);
     allocated += share;
-    return { merchant_id: m.merchant_id, share_cents: int(share), fee_bps: int(feeBps) };
+    return { merchant_id: m.merchant_id, share_cents: int(share), fee_bps: feeBps };
   });
 }
```

```diff
--- a/examples/escrow-system/views/escrow_queue.sql
+++ b/examples/escrow-system/views/escrow_queue.sql
@@ -2,26 +2,26 @@
 -- @key order_id
 -- @priority risk_rank
 -- @optional status_filter
-SELECT
-  partition_key AS order_id,
-  CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
-  json_extract(json_state, '$.status') AS status,
-  json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
-  CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
-  state_epoch AS row_epoch
-FROM cells
-WHERE cell_type = 'escrow_order'
-  AND deleted_at IS NULL
-  AND (:scope_key = '*' OR scope_key = :scope_key)
-  AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
-  AND (
-    :cursor_priority IS NULL
-    OR :cursor IS NULL
-    OR (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) < :cursor_priority
-    OR (
-      (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) = :cursor_priority
-      AND partition_key > :cursor
-    )
-  )
+WITH ranked AS (
+  SELECT
+    partition_key AS order_id,
+    CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
+    json_extract(json_state, '$.status') AS status,
+    json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
+    CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
+    state_epoch AS row_epoch
+  FROM cells
+  WHERE cell_type = 'escrow_order'
+    AND deleted_at IS NULL
+    AND (:scope_key = '*' OR scope_key = :scope_key)
+    AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
+)
+SELECT order_id, risk_rank, status, buyer_account_id, gross_cents, row_epoch
+FROM ranked
+WHERE (
+  :cursor_priority IS NULL
+  OR :cursor IS NULL
+  OR risk_rank < :cursor_priority
+  OR (risk_rank = :cursor_priority AND order_id > :cursor)
+)
 ORDER BY risk_rank DESC, order_id ASC
 LIMIT :limit;
```

```diff
--- a/examples/escrow-system/resources/slack.ts
+++ b/examples/escrow-system/resources/slack.ts
@@ -11,7 +11,6 @@ export default resource("slack")
       method: "POST",
       path: "/chat.postMessage",
       delivery: "idempotent",
-      idempotencyHeader: "Idempotency-Key",
       req: s.object({ channel: s.string(), text: s.string() }),
       res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
       simMock: { ok: true, ts: "1700000000.000100" },
```

```diff
--- a/examples/escrow-system/cells/buyer_profile.ts
+++ b/examples/escrow-system/cells/buyer_profile.ts
@@ -1,22 +1,27 @@
 import { cell, s } from "@capcli/sdk";
 
+const buyerFields = {
+  account_id: s.string(),
+  blocked: s.boolean(),
+  manual_review: s.boolean(),
+  tier: s.enum(["standard", "vip"]),
+};
+
 export const { manifest, handle, fixtures } = cell("buyer_profile")
   .doc("Buyer risk posture & manual-review flags keyed by account_id")
   .summary("Buyer risk posture and review flags")
   .partitioned("account_id")
   .state(
     s.object({
-      account_id: s.string(),
-      blocked: s.boolean().index().doc("Hard block prevents new escrow creation"),
-      manual_review: s.boolean().index().doc("Forces steward approval before capture"),
-      tier: s.enum(["standard", "vip"]),
+      ...buyerFields,
+      blocked: buyerFields.blocked.index().doc("Hard block prevents new escrow creation"),
+      manual_review: buyerFields.manual_review.index().doc("Forces steward approval before capture"),
     }),
   )
   .rights([])
   .messages({
     upsert: {
-      schema: s.object({ account_id: s.string(), blocked: s.boolean(), manual_review: s.boolean(), tier: s.enum(["standard", "vip"]) }),
+      schema: s.object(buyerFields),
       requireClean: true,
     },
   })
```

```diff
--- a/examples/escrow-system/cells/risk_policy.ts
+++ b/examples/escrow-system/cells/risk_policy.ts
@@ -1,13 +1,15 @@
-import { cell, s } from "@capcli/sdk";
+import { cell, int, s } from "@capcli/sdk";
+
+const riskPolicySchema = s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() });
 
 export const { manifest, handle, fixtures } = cell("risk_policy")
   .doc("Per-scope singleton risk policy state with tombstone reset")
   .summary("Per-scope singleton risk thresholds")
   .singleton()
   .rights([])
-  .state(s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }))
+  .state(riskPolicySchema)
   .messages({
     configure: {
-      schema: s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }),
+      schema: riskPolicySchema,
       requireClean: true,
       requireRight: "approve:escrow.policy",
     },
@@ -19,9 +21,17 @@ export const { manifest, handle, fixtures } = cell("risk_policy")
   })
   .fixtures((f) => [
     f.turn({
-      name: "singleton_configure_and_delete",
+      name: "singleton_configure",
+      golden: false,
+      state: null,
+      message: "configure",
+      payload: { high_value_cents: int(50_000), freeze_captures: true },
+      expectEffects: [{ kind: "Mutate" }],
+    }),
+    f.turn({
+      name: "singleton_reset_deletes",
       golden: false,
-      state: { high_value_cents: 50_000, freeze_captures: true },
+      state: { high_value_cents: int(50_000), freeze_captures: true },
       message: "reset",
       payload: {},
       expectEffects: [{ kind: "Mutate" }],
```

```diff
--- a/examples/escrow-system/cells/ledger.ts
+++ b/examples/escrow-system/cells/ledger.ts
@@ -1,5 +1,7 @@
 import { cell, int, s } from "@capcli/sdk";
 
+const ZERO_CENTS = int(0);
+
 export const { manifest, handle, fixtures } = cell("ledger")
   .doc("Double-entry escrow fund reservation actor keyed by order_id")
   .summary("Double-entry escrow fund reservation")
@@ -39,7 +41,8 @@ export const { manifest, handle, fixtures } = cell("ledger")
     reserve: ({ state, payload, ctx }) => {
       if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
       if (state?.status === "reserved" && payload.amount_cents === state.amount_cents) {
-        return [ctx.send("escrow_order.ledger_reserved", { hold_id: state.hold_id ?? "", ok: true }, { partitionKey: payload.order_id })];
+        if (state.hold_id === null) return [ctx.fail("missing_hold_id")];
+        return [ctx.send("escrow_order.ledger_reserved", { hold_id: state.hold_id, ok: true }, { partitionKey: payload.order_id })];
       }
       if (payload.amount_cents <= 0 || (state && state.status !== "open")) {
         return [ctx.send("escrow_order.ledger_reserved", { hold_id: "", ok: false }, { partitionKey: payload.order_id })];
@@ -59,13 +62,13 @@ export const { manifest, handle, fixtures } = cell("ledger")
     release: ({ state, payload, ctx }) => {
       if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
       if (!state || state.status === "committed" || state.status === "released" || state.status === "refunded") return [];
-      return [ctx.mutate({ status: "released", amount_cents: int(0), hold_id: state.hold_id })];
+      return [ctx.mutate({ status: "released", amount_cents: ZERO_CENTS, hold_id: state.hold_id })];
     },
     refund: ({ state, payload, ctx }) => {
       if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
       if (state?.status === "refunded") return [];
       if (!state || state.status !== "committed") return [ctx.fail("ledger_not_committed")];
-      return [ctx.mutate({ status: "refunded", amount_cents: int(0), hold_id: state.hold_id })];
+      return [ctx.mutate({ status: "refunded", amount_cents: ZERO_CENTS, hold_id: state.hold_id })];
     },
   })
   .fixtures((f) => [
```

Note on `escrow_queue.sql`: `gross_cents` stays honestly nullable when `escrow` is `null`—do **not** fake it with `COALESCE(..., 0)`; the fix belongs in `contracts.core.ts` (Part 3/3 checklist). Also `escrow_order.stripe_terminal_reply` cannot be split into two messages without hitting the `≤ 10` message-type ceiling (`escrow_order` is already at 10/10).

Say `next` for **Part 2/3**.

### Part 2/3 — `cells/escrow_order/**` & `scenarios/escrow_e2e.ts`

*Note:* `stripe_terminal_reply` remains 1 message (`escrow_order` sits at the `10/10` message-type ceiling); `...(precondition !== undefined ? { precondition } : {})` stays until `@capcli/sdk` drops `exactOptionalPropertyTypes` friction on `awaitSend`. `import type { ... } from "@capcli/contracts"` is explicitly permitted by `ast_purity`.

```diff
--- a/examples/escrow-system/cells/escrow_order/src/schemas.ts
+++ b/examples/escrow-system/cells/escrow_order/src/schemas.ts
@@ -54,3 +54,4 @@ export const stripeWebhookCapturedSchema = s.object({
 export const reconcileWebhookSchema = s.object({ psp_intent_id: str, decision: s.enum(["commit", "release"]) });
 export const stripeTerminalReplySchema = s.ioReply("stripe", "refund");
 export const sagaTimeoutSchema = s.object({ phase: s.enum(["reserve", "intent", "approval", "capture"]) });
+export const fraudFlaggedSchema = s.object({ order_id: str, reason: str });
```

```diff
--- a/examples/escrow-system/cells/escrow_order/src/logic.ts
+++ b/examples/escrow-system/cells/escrow_order/src/logic.ts
@@ -1,35 +1,52 @@
-import type { Effect, Int } from "@capcli/protocol";
+import type { CellMessages, CellStates, IoOperations, TopicMessages } from "@capcli/contracts";
+import type { Effect, Int, JcsValue } from "@capcli/protocol";
 import { int } from "@capcli/sdk";
 import { computePlatformSplits } from "../../../lib/escrow_math";
 
-export interface SplitEntry {
-  merchant_id: string;
-  share_cents: Int;
-  fee_bps: Int;
-  settled_at?: Int | undefined;
-}
-
-export interface EscrowDetails {
-  psp_intent_id: string;
-  currency: "USD";
-  gross_cents: Int;
-  splits: readonly SplitEntry[];
-  receipt_blob: string | null;
-}
-
-export interface EscrowOrderState {
-  status: "awaiting_payment" | "reserved" | "awaiting_approval" | "webhook_received" | "captured" | "disputed" | "failed";
-  buyer: { account_id: string; email: string; tax_ref: string };
-  escrow: EscrowDetails | null;
-  approval_gate: { gate_id: string; reason: "high_value" | "risk_flag" } | null;
-  meta: { last_corr_id: string; turn_seq: Int };
-}
+export type EscrowOrderState = CellStates["escrow_order"];
+export type EscrowStatus = EscrowOrderState["status"];
+export type EscrowDetails = NonNullable<EscrowOrderState["escrow"]>;
+export type CheckoutPayload = CellMessages["escrow_order.checkout_submitted"];
+export type SagaPhase = CellMessages["escrow_order.saga_timeout"]["phase"];
+export type EscrowSelfMsg = "ledger_reserved" | "stripe_intent_ready" | "stripe_captured" | "stripe_terminal_reply" | "saga_timeout";
+export type JcsRow = { readonly [key: string]: JcsValue };
+
+export interface BuyerRiskRow {
+  readonly account_id: string;
+  readonly blocked: boolean;
+  readonly manual_review: boolean;
+}
+
+export interface RiskPolicyRow {
+  readonly high_value_cents: number;
+  readonly freeze_captures: boolean;
+}
+
+export function readBuyerRisk(row: JcsRow | undefined): BuyerRiskRow | undefined {
+  if (!row) return undefined;
+  const accountId = row["account_id"];
+  const blocked = row["blocked"];
+  const manualReview = row["manual_review"];
+  if (typeof accountId !== "string" || typeof blocked !== "number" || typeof manualReview !== "number") return undefined;
+  return { account_id: accountId, blocked: blocked === 1, manual_review: manualReview === 1 };
+}
+
+export function readRiskPolicy(row: JcsRow | undefined): RiskPolicyRow | undefined {
+  if (!row) return undefined;
+  const threshold = row["high_value_cents"];
+  const freeze = row["freeze_captures"];
+  if (typeof threshold !== "number" || typeof freeze !== "number") return undefined;
+  return { high_value_cents: threshold, freeze_captures: freeze === 1 };
+}
+
+export function isTerminalStatus(status: EscrowStatus): boolean {
+  switch (status) {
+    case "captured":
+    case "disputed":
+    case "failed":
+      return true;
+    case "awaiting_payment":
+    case "reserved":
+    case "awaiting_approval":
+    case "webhook_received":
+      return false;
+  }
+}
+
+export const isParkedStatus = (status: EscrowStatus): boolean => status === "awaiting_approval" || status === "webhook_received";
+export const isSettledStatus = (status: EscrowStatus): boolean => status === "captured" || status === "webhook_received";
 
 export function upcastV1State(old: {
   status: "awaiting_payment" | "reserved" | "captured" | "disputed" | "failed";
@@ -45,15 +62,7 @@ export function upcastV1State(old: {
   };
 }
 
-export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gross_cents: Int }): {
-  order_id: string;
-  buyer_account_id: string;
-  buyer_email: string;
-  buyer_tax_ref: string;
-  gross_cents: Int;
-  merchants: { merchant_id: string; bps: Int }[];
-  invoice_pdf_blob: null;
-} {
+export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gross_cents: Int }): CheckoutPayload {
   return {
     order_id: old.order_id,
     buyer_account_id: old.buyer_id,
@@ -65,17 +74,7 @@ export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gros
   };
 }
 
-export function buildInitialEscrowState(
-  p: {
-    buyer_account_id: string;
-    buyer_email: string;
-    buyer_tax_ref: string;
-    gross_cents: Int;
-    merchants: readonly { merchant_id: string; bps: Int }[];
-    invoice_pdf_blob: string | null;
-  },
-  corrId: string,
-): EscrowOrderState {
+export function buildInitialEscrowState(p: CheckoutPayload, corrId: string): EscrowOrderState {
   return {
     status: "awaiting_payment",
     buyer: { account_id: p.buyer_account_id, email: p.buyer_email, tax_ref: p.buyer_tax_ref },
@@ -91,59 +90,56 @@ export function buildInitialEscrowState(
   };
 }
 
-export function nextTurnMeta(state: EscrowOrderState): { last_corr_id: string; turn_seq: Int } {
-  return { ...state.meta, turn_seq: int(state.meta.turn_seq + 1) };
+export function nextTurnMeta(state: EscrowOrderState, corrId?: string): EscrowOrderState["meta"] {
+  return { last_corr_id: corrId ?? state.meta.last_corr_id, turn_seq: int(state.meta.turn_seq + 1) };
 }
 
-export interface TerminalEffectCtx {
+export interface EscrowBaseCtx {
   readonly partitionKey: string;
+  readonly corrId: string;
+  readonly ts: number;
   fail(reason: string): Effect;
   mutate(next: EscrowOrderState): Effect;
   cancelSelfCorr(corrId?: string): Effect;
-  send(target: "ledger.release", payload: { order_id: string }): Effect;
-  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): Effect;
-  io(resourceId: "stripe", op: "cancel_intent", request: { id: string }, replyTo: "escrow_order.stripe_terminal_reply"): Effect;
-  io(resourceId: "stripe", op: "refund", request: { payment_intent: string }, replyTo: "escrow_order.stripe_terminal_reply"): Effect;
-  self<TMsg extends "stripe_terminal_reply">(msg: TMsg): `escrow_order.${TMsg}`;
+  self<TMsg extends EscrowSelfMsg>(msg: TMsg): `escrow_order.${TMsg}`;
+  send(target: "ledger.commit", payload: CellMessages["ledger.commit"]): Effect;
+  send(target: "ledger.release", payload: CellMessages["ledger.release"]): Effect;
+  send(target: "ledger.refund", payload: CellMessages["ledger.refund"]): Effect;
+  send(target: "topic.escrow_event", payload: TopicMessages["topic.escrow_event"]): Effect;
+  io(
+    resourceId: "stripe",
+    op: "cancel_intent",
+    request: IoOperations["stripe"]["cancel_intent"]["req"],
+    replyTo: "escrow_order.stripe_terminal_reply",
+  ): Effect;
+  io(
+    resourceId: "stripe",
+    op: "refund",
+    request: IoOperations["stripe"]["refund"]["req"],
+    replyTo: "escrow_order.stripe_terminal_reply",
+  ): Effect;
 }
 
-export type CaptureCommitCtx = TerminalEffectCtx & {
-  readonly ts: number;
-  send(target: "ledger.commit", payload: { order_id: string; settled_cents: Int }): Effect;
-};
-
-export type FraudEffectCtx = TerminalEffectCtx & {
-  send(target: "ledger.refund", payload: { order_id: string }): Effect;
-};
-
-const terminalStripeEffect = (ctx: TerminalEffectCtx, pspId: string, settled: boolean): Effect | null => {
+const terminalStripeEffect = (ctx: EscrowBaseCtx, pspId: string, settled: boolean): Effect | null => {
   if (pspId.length === 0) return null;
   if (settled) return ctx.io("stripe", "refund", { payment_intent: pspId }, ctx.self("stripe_terminal_reply"));
   return ctx.io("stripe", "cancel_intent", { id: pspId }, ctx.self("stripe_terminal_reply"));
 };
 
 const terminalEffects = (
-  ctx: TerminalEffectCtx,
+  ctx: EscrowBaseCtx,
   state: EscrowOrderState,
   next: EscrowOrderState,
   stripeEff: Effect | null,
   ledgerEff: Effect,
 ): Effect[] => [ctx.cancelSelfCorr(state.meta.last_corr_id), ctx.mutate(next), ...(stripeEff !== null ? [stripeEff] : []), ledgerEff];
 
-export function failAndReleaseEffects(ctx: TerminalEffectCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] {
+export function failAndReleaseEffects(ctx: EscrowBaseCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] {
   const base = terminalEffects(
     ctx,
     state,
     { ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) },
     terminalStripeEffect(ctx, state.escrow?.psp_intent_id ?? "", state.status === "webhook_received"),
     ctx.send("ledger.release", { order_id: ctx.partitionKey }),
   );
   return eventKind ? [...base, ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: eventKind })] : base;
 }
 
-export function fraudFlaggedEffects(ctx: FraudEffectCtx, state: EscrowOrderState | null, orderId: string): readonly Effect[] {
+export function fraudFlaggedEffects(ctx: EscrowBaseCtx, state: EscrowOrderState | null, orderId: string): readonly Effect[] {
   if (orderId !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
   if (!state?.escrow) return [ctx.fail("unknown_order")];
   if (state.status === "disputed" || state.status === "failed") {
     return [ctx.fail(state.status === "disputed" ? "already_disputed" : "invalid_fraud_state")];
   }
-  const settled = state.status === "captured" || state.status === "webhook_received";
+  const settled = isSettledStatus(state.status);
   return terminalEffects(
     ctx,
     state,
     { ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) },
     terminalStripeEffect(ctx, state.escrow.psp_intent_id, settled),
     settled ? ctx.send("ledger.refund", { order_id: ctx.partitionKey }) : ctx.send("ledger.release", { order_id: ctx.partitionKey }),
   );
 }
 
 export function captureCommitEffects(
-  ctx: CaptureCommitCtx,
+  ctx: EscrowBaseCtx,
   state: EscrowOrderState,
   escrow: EscrowDetails,
   kind: string,
 ): readonly Effect[] {
   return [
     ctx.cancelSelfCorr(state.meta.last_corr_id),
     ctx.cancelSelfCorr(),
     ctx.mutate({
       ...state,
       status: "captured",
+      approval_gate: null,
       escrow: { ...escrow, splits: escrow.splits.map((sp) => ({ ...sp, settled_at: int(ctx.ts) })) },
       meta: nextTurnMeta(state),
     }),
     ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: escrow.gross_cents }),
     ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind }),
   ];
 }
```

```diff
--- a/examples/escrow-system/cells/escrow_order/src/saga.ts
+++ b/examples/escrow-system/cells/escrow_order/src/saga.ts
@@ -1,49 +1,53 @@
-import type { Effect, Int, JcsValue, SignalPrecondition } from "@capcli/protocol";
+import type { CellMessages, IoOperations } from "@capcli/contracts";
+import type { Effect, Int, SignalPrecondition } from "@capcli/protocol";
 import { isValidCheckoutBuyer, isValidMerchantSplits } from "../../../lib/escrow_math";
-import { type EscrowDetails, type EscrowOrderState, buildInitialEscrowState } from "./logic";
+import {
+  type BuyerRiskRow,
+  type CheckoutPayload,
+  type EscrowBaseCtx,
+  type EscrowDetails,
+  type EscrowOrderState,
+  type RiskPolicyRow,
+  type SagaPhase,
+  buildInitialEscrowState,
+  isParkedStatus,
+  nextTurnMeta,
+} from "./logic";
 
-export function sagaTimeoutOpts<TReply, TTimeout>(
-  replyTo: TReply,
-  onTimeout: TTimeout,
-  phase: "reserve" | "intent" | "approval" | "capture",
-  timeoutMs = 20_000,
-): {
+export interface SagaOpts<TReply extends string> {
   replyTo: TReply;
   timeoutSlot: "saga";
   timeoutMs: number;
-  onTimeout: TTimeout;
-  timeoutPayload: { phase: "reserve" | "intent" | "approval" | "capture" };
-} {
-  return { replyTo, timeoutSlot: "saga", timeoutMs, onTimeout, timeoutPayload: { phase } };
+  onTimeout: "escrow_order.saga_timeout";
+  timeoutPayload: CellMessages["escrow_order.saga_timeout"];
 }
 
-type SagaOpts<TReply extends string> = ReturnType<typeof sagaTimeoutOpts<`escrow_order.${TReply}`, "escrow_order.saga_timeout">>;
+export const sagaTimeoutOpts = <TReply extends `escrow_order.${string}`>(
+  replyTo: TReply,
+  onTimeout: "escrow_order.saga_timeout",
+  phase: SagaPhase,
+  timeoutMs = 20_000,
+): SagaOpts<TReply> => ({ replyTo, timeoutSlot: "saga", timeoutMs, onTimeout, timeoutPayload: { phase } });
 
-export interface SagaIoCtx {
+export interface SagaCtx extends EscrowBaseCtx {
   awaitIo(
     resourceId: "stripe",
     op: "create_intent",
-    request: { amount: Int; currency: "USD" },
-    opts: SagaOpts<"stripe_intent_ready">,
+    request: IoOperations["stripe"]["create_intent"]["req"],
+    opts: SagaOpts<"escrow_order.stripe_intent_ready">,
   ): readonly Effect[];
   awaitIo(
     resourceId: "stripe",
     op: "capture",
-    request: { id: string; amount_to_capture: Int },
-    opts: SagaOpts<"stripe_captured">,
+    request: IoOperations["stripe"]["capture"]["req"],
+    opts: SagaOpts<"escrow_order.stripe_captured">,
   ): readonly Effect[];
   awaitSend(
     target: "ledger.reserve",
-    payload: { order_id: string; amount_cents: Int },
-    opts: SagaOpts<"ledger_reserved"> & { precondition?: SignalPrecondition },
+    payload: CellMessages["ledger.reserve"],
+    opts: SagaOpts<"escrow_order.ledger_reserved"> & { precondition?: SignalPrecondition },
   ): readonly Effect[];
-  self<TMsg extends "ledger_reserved" | "stripe_intent_ready" | "stripe_captured" | "saga_timeout">(msg: TMsg): `escrow_order.${TMsg}`;
 }
 
-export function reserveLedgerEffects(ctx: SagaIoCtx, orderId: string, gross: Int, precondition?: SignalPrecondition): readonly Effect[] {
+export function reserveLedgerEffects(ctx: SagaCtx, orderId: string, gross: Int, precondition?: SignalPrecondition): readonly Effect[] {
   return ctx.awaitSend(
     "ledger.reserve",
     { order_id: orderId, amount_cents: gross },
@@ -54,7 +58,7 @@ export function reserveLedgerEffects(ctx: SagaIoCtx, orderId: string, gross: Int
   );
 }
 
-export function createIntentEffects(ctx: SagaIoCtx, gross: Int): readonly Effect[] {
+export function createIntentEffects(ctx: SagaCtx, gross: Int): readonly Effect[] {
   return ctx.awaitIo(
     "stripe",
     "create_intent",
@@ -63,7 +67,7 @@ export function createIntentEffects(ctx: SagaIoCtx, gross: Int): readonly Effect
   );
 }
 
-export function captureIntentEffects(ctx: SagaIoCtx, escrow: EscrowDetails): readonly Effect[] {
+export function captureIntentEffects(ctx: SagaCtx, escrow: EscrowDetails): readonly Effect[] {
   return ctx.awaitIo(
     "stripe",
     "capture",
@@ -72,49 +76,34 @@ export function captureIntentEffects(ctx: SagaIoCtx, escrow: EscrowDetails): rea
   );
 }
 
-export interface CheckoutPayload {
-  order_id: string;
-  buyer_account_id: string;
-  buyer_email: string;
-  buyer_tax_ref: string;
-  gross_cents: Int;
-  merchants: readonly { merchant_id: string; bps: Int }[];
-  invoice_pdf_blob: string | null;
-}
-
-export interface CheckoutCtx extends SagaIoCtx {
-  readonly partitionKey: string;
-  readonly corrId: string;
-  fail(reason: string): Effect;
-  mutate(next: EscrowOrderState): Effect;
-  cancelSelfCorr(corrId?: string): Effect;
-  send(target: "ledger.commit", payload: { order_id: string; settled_cents: Int }): Effect;
-}
-
-const redriveCheckoutEffects = (ctx: CheckoutCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
+const redriveCheckoutEffects = (ctx: SagaCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
   if (state.escrow === null || state.status === "awaiting_payment") return reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents);
   return state.escrow.psp_intent_id.length === 0
     ? createIntentEffects(ctx, state.escrow.gross_cents)
     : captureIntentEffects(ctx, state.escrow);
 };
 
-const resumeCheckoutEffects = (ctx: CheckoutCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
+const resumeCheckoutEffects = (ctx: SagaCtx, state: EscrowOrderState, payload: CheckoutPayload): readonly Effect[] => {
   const sameOrder = state.buyer.account_id === payload.buyer_account_id && state.escrow?.gross_cents === payload.gross_cents;
-  if (!sameOrder || state.escrow === null || ["failed", "disputed"].includes(state.status)) {
+  if (!sameOrder || state.escrow === null || state.status === "failed" || state.status === "disputed") {
     return [ctx.fail("duplicate_checkout_init")];
   }
   if (state.status === "captured")
     return [ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents })];
-  if (["awaiting_approval", "webhook_received"].includes(state.status)) return [];
-  return [ctx.cancelSelfCorr(state.meta.last_corr_id), ...redriveCheckoutEffects(ctx, state, payload)];
+  if (isParkedStatus(state.status)) return [];
+  return [
+    ctx.cancelSelfCorr(state.meta.last_corr_id),
+    ctx.mutate({ ...state, meta: nextTurnMeta(state, ctx.corrId) }),
+    ...redriveCheckoutEffects(ctx, state, payload),
+  ];
 };
 
 export function checkoutEffects(
-  ctx: CheckoutCtx,
+  ctx: SagaCtx,
   state: EscrowOrderState | null,
   payload: CheckoutPayload,
-  risk: { readonly [key: string]: JcsValue } | undefined,
+  risk: BuyerRiskRow | undefined,
   fence: SignalPrecondition["view_fence"],
 ): readonly Effect[] {
   if (payload.order_id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
@@ -123,7 +112,7 @@ export function checkoutEffects(
     return [ctx.fail("invalid_checkout_input")];
   if (state !== null) return resumeCheckoutEffects(ctx, state, payload);
   if (risk === undefined) return [ctx.fail("unknown_buyer_profile")];
-  if (risk["blocked"] === 1) return [ctx.fail("buyer_risk_blocked")];
+  if (risk.blocked) return [ctx.fail("buyer_risk_blocked")];
   return [
     ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
     ...reserveLedgerEffects(ctx, payload.order_id, payload.gross_cents, { view_fence: fence }),
@@ -131,11 +120,10 @@ export function checkoutEffects(
 }
 
 export function approvalReason(
-  policy: { readonly [key: string]: JcsValue } | undefined,
-  risk: { readonly [key: string]: JcsValue } | undefined,
+  policy: RiskPolicyRow | undefined,
+  risk: BuyerRiskRow | undefined,
   grossCents: Int,
 ): "high_value" | "risk_flag" | null {
-  const threshold = policy?.["high_value_cents"];
-  if (grossCents >= (typeof threshold === "number" ? threshold : 100_000)) return "high_value";
-  return risk?.["manual_review"] === 1 || policy?.["freeze_captures"] === 1 ? "risk_flag" : null;
+  if (grossCents >= (policy?.high_value_cents ?? 100_000)) return "high_value";
+  return risk?.manual_review || policy?.freeze_captures ? "risk_flag" : null;
 }
```

```diff
--- a/examples/escrow-system/cells/escrow_order/index.ts
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -1,19 +1,27 @@
-import type { SchemaDef } from "@capcli/protocol";
-import { cell, s } from "@capcli/sdk";
+import type { CellMessages } from "@capcli/contracts";
+import { cell } from "@capcli/sdk";
+import { isValidWebhookReplayWindow } from "../../../lib/escrow_math";
 import { fraudRefundFixture, highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns";
 import {
+  type BuyerRiskRow,
   type EscrowOrderState,
+  type EscrowStatus,
+  type JcsRow,
   captureCommitEffects,
   failAndReleaseEffects,
   fraudFlaggedEffects,
+  isTerminalStatus,
   nextTurnMeta,
+  readBuyerRisk,
+  readRiskPolicy,
   upcastV1Checkout,
   upcastV1State,
 } from "./src/logic";
 import { approvalReason, captureIntentEffects, checkoutEffects, createIntentEffects } from "./src/saga";
 import {
   stewardApprovedSchema as approvedSchema,
   stripeCapturedSchema as capturedSchema,
   checkoutSubmittedSchema as checkoutSchema,
   checkoutSubmittedV1Schema as checkoutV1Schema,
+  fraudFlaggedSchema as fraudSchema,
   stripeIntentReadySchema as intentSchema,
   reconcileWebhookSchema as reconcileSchema,
   ledgerReservedSchema as reservedSchema,
@@ -24,39 +32,48 @@ import {
   stripeWebhookCapturedSchema as webhookSchema,
 } from "./src/schemas";
 
-const str: SchemaDef<string> = s.string();
-const fraudSchema = s.object({ order_id: str, reason: str });
-const tr = (to: string, froms: readonly string[]) => froms.map((from) => [from, to] as const);
-const pr = (from: string, tos: readonly string[]) => tos.map((to) => [from, to] as const);
+type TransitionState = "null" | EscrowStatus;
+const tr = (to: EscrowStatus, froms: readonly TransitionState[]) => froms.map((from) => [from, to] as const);
+const pr = (from: TransitionState, tos: readonly EscrowStatus[]) => tos.map((to) => [from, to] as const);
 const clean = { requireClean: true } as const;
 const unclean = { requireClean: false } as const;
+const findBuyerRisk = (items: readonly JcsRow[], accountId: string): BuyerRiskRow | undefined =>
+  readBuyerRisk(items.find((r) => r["account_id"] === accountId));
 
 export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
-  .doc("Escrow")
+  .doc("Durable multi-step escrow order saga with human high-value gate")
+  .summary("Escrow saga: high-value gate")
   .partitioned("order_id")
   .limits({ turnBudget: 14 })
   .state(stateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, stateV1Schema, upcastV1State))
   .rights([
-    ...(["create_intent", "capture", "cancel_intent", "refund"] as const).map((op) => `io:stripe.${op}` as const),
-    ...(["reserve", "commit", "release", "refund"] as const).map((op) => `emit:ledger.${op}` as const),
+    "io:stripe.create_intent",
+    "io:stripe.capture",
+    "io:stripe.cancel_intent",
+    "io:stripe.refund",
+    "emit:ledger.reserve",
+    "emit:ledger.commit",
+    "emit:ledger.release",
+    "emit:ledger.refund",
     "emit:topic.escrow_event",
-    "view:*",
+    "view:buyer_risk_profile",
+    "view:risk_policy_current",
   ])
   .messages({
     checkout_submitted: {
       schema: checkoutSchema,
-      prefetch: { risk: ["buyer_risk_profile", (p: { buyer_account_id: string }) => ({ account_id: p.buyer_account_id })] },
+      prefetch: { risk: ["buyer_risk_profile", (p: CellMessages["escrow_order.checkout_submitted"]) => ({ account_id: p.buyer_account_id })] },
       ...clean,
-      transitions: [["null", "awaiting_payment"]],
+      transitions: [
+        ["null", "awaiting_payment"],
+        ["awaiting_payment", "awaiting_payment"],
+        ["reserved", "reserved"],
+      ],
       upcast: (u) => u.from(1, checkoutV1Schema, upcastV1Checkout),
     },
     ledger_reserved: {
       schema: reservedSchema,
       ...clean,
       transitions: pr("awaiting_payment", ["reserved", "failed"]),
     },
     stripe_intent_ready: {
       schema: intentSchema,
       prefetch: {
-        risk: ["buyer_risk_profile", (_p: unknown, state: EscrowOrderState | null) => ({ account_id: state?.buyer.account_id ?? "*" })],
+        risk: [
+          "buyer_risk_profile",
+          (_p: CellMessages["escrow_order.stripe_intent_ready"], state: EscrowOrderState | null) => ({
+            account_id: state?.buyer.account_id ?? "",
+          }),
+        ],
         policy: ["risk_policy_current", () => ({})],
       },
       ...unclean,
@@ -91,13 +108,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
   })
   .handlers({
     checkout_submitted: ({ state, payload, views, ctx }) =>
-      checkoutEffects(
-        ctx,
-        state,
-        payload,
-        views.risk.items.find((r) => r["account_id"] === payload.buyer_account_id),
-        views.risk.fence(),
-      ),
+      checkoutEffects(ctx, state, payload, findBuyerRisk(views.risk.items, payload.buyer_account_id), views.risk.fence()),
     ledger_reserved: ({ state, payload, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       if (state.status !== "awaiting_payment") return [];
@@ -119,8 +130,8 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
       if (!payload.ok || !payload.data?.id) return failAndReleaseEffects(ctx, state);
       const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
       const reason = approvalReason(
-        views.policy?.items[0],
-        views.risk.items.find((r) => r["account_id"] === state.buyer.account_id),
+        readRiskPolicy(views.policy?.items[0]),
+        findBuyerRisk(views.risk.items, state.buyer.account_id),
         escrow.gross_cents,
       );
       if (reason !== null) {
@@ -143,7 +154,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
     },
     stripe_captured: ({ state, payload, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
-      if (["webhook_received", "captured", "disputed", "failed"].includes(state.status)) return [];
+      if (isTerminalStatus(state.status) || state.status === "webhook_received") return [];
       if (!payload.ok || payload.data?.status !== "succeeded") return failAndReleaseEffects(ctx, state);
       return captureCommitEffects(ctx, state, state.escrow, "order_captured");
     },
@@ -155,7 +166,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
       if (!state.escrow.psp_intent_id || payload.psp_intent_id !== state.escrow.psp_intent_id) {
         return [ctx.fail("intent_mismatch")];
       }
-      if (ctx.taint === "untrusted" && Math.abs(ctx.ts - payload.webhook_ts * 1000) > 300_000) {
+      if (ctx.taint === "untrusted" && !isValidWebhookReplayWindow(payload.webhook_ts * 1000, ctx.ts)) {
         return [ctx.fail("webhook_replay_window")];
       }
       if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
@@ -173,7 +184,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
     stripe_terminal_reply: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_failed")] : []),
     fraud_flagged: ({ state, payload, ctx }) => fraudFlaggedEffects(ctx, state, payload.order_id),
     saga_timeout: ({ state, payload, ctx }) =>
-      !state || ["captured", "failed", "disputed", "webhook_received"].includes(state.status)
+      !state || isTerminalStatus(state.status) || state.status === "webhook_received"
         ? []
         : failAndReleaseEffects(ctx, state, `timeout_${payload.phase}`),
   })
```

```diff
--- a/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
+++ b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
@@ -1,3 +1,8 @@
+import type { Views } from "@capcli/contracts";
+import type { Effect } from "@capcli/protocol";
+import { int } from "@capcli/sdk";
+import type { EscrowOrderState } from "../src/logic";
+
 const orderState = (
   status: "reserved" | "captured",
   accountId: string,
@@ -6,23 +11,23 @@ const orderState = (
   share: number,
   corr: string,
   seq: number,
-) => ({
+): EscrowOrderState => ({
   status,
   buyer: { account_id: accountId, email: "a@b.com", tax_ref: "TX-1" },
   escrow: {
     psp_intent_id: pspId,
-    currency: "USD" as const,
-    gross_cents: gross,
-    splits: [{ merchant_id: "m_1", share_cents: share, fee_bps: 500 }],
+    currency: "USD",
+    gross_cents: int(gross),
+    splits: [{ merchant_id: "m_1", share_cents: int(share), fee_bps: int(500) }],
     receipt_blob: null,
   },
   approval_gate: null,
-  meta: { last_corr_id: corr, turn_seq: seq },
+  meta: { last_corr_id: corr, turn_seq: int(seq) },
 });
 
-const mutateSendCancelSend = (target: string) => [
-  { kind: "Mutate" as const },
-  { kind: "Send" as const, target },
-  { kind: "Cancel" as const },
-  { kind: "Send" as const },
+const mutateSendCancelSend = (target: string): readonly { readonly kind: Effect["kind"]; readonly target?: string }[] => [
+  { kind: "Mutate" },
+  { kind: "Send", target },
+  { kind: "Cancel" },
+  { kind: "Send" },
 ];
 
 export const highValueApprovalFixture = () => ({
@@ -31,7 +36,10 @@ export const highValueApprovalFixture = () => ({
   state: orderState("reserved", "acct_9", "", 150_000, 142_500, "corr_1", 2),
   message: "stripe_intent_ready" as const,
   payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
-  prefetched: { risk: { items: [] }, policy: { items: [] } },
+  prefetched: {
+    risk: { items: [] as readonly Views["buyer_risk_profile"]["row"][] },
+    policy: { items: [] as readonly Views["risk_policy_current"]["row"][] },
+  },
   expectEffects: mutateSendCancelSend("topic.escrow_event"),
 });
 
@@ -41,8 +49,17 @@ export const v1CheckoutFixture = () => ({
   schemaVer: 1,
   state: null,
   message: "checkout_submitted" as const,
-  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
-  prefetched: { risk: { items: [{ account_id: "acct_1", blocked: 0, manual_review: 0, tier: "standard", row_epoch: 1 }] } },
+  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: int(10_000) },
+  prefetched: {
+    risk: {
+      items: [
+        { account_id: "acct_1", blocked: int(0), manual_review: int(0), tier: "standard", row_epoch: int(1) },
+      ] satisfies readonly Views["buyer_risk_profile"]["row"][],
+    },
+  },
   expectEffects: mutateSendCancelSend("ledger.reserve"),
 });
```

Wait—spot one slip in `turns.ts` above before you apply: `[] as readonly Views[...]` uses `as`! Swap those two `as` casts for zero-cast `satisfies` + typed constants:

```diff
--- a/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
+++ b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
@@ -1,3 +1,11 @@
+import type { Views } from "@capcli/contracts";
+import type { Effect } from "@capcli/protocol";
+import { int } from "@capcli/sdk";
+import type { EscrowOrderState } from "../src/logic";
+
+const EMPTY_RISK_ROWS: readonly Views["buyer_risk_profile"]["row"][] = [];
+const EMPTY_POLICY_ROWS: readonly Views["risk_policy_current"]["row"][] = [];
+
 const orderState = (
   status: "reserved" | "captured",
   accountId: string,
@@ -6,23 +14,23 @@ const orderState = (
   share: number,
   corr: string,
   seq: number,
-) => ({
+): EscrowOrderState => ({
   status,
   buyer: { account_id: accountId, email: "a@b.com", tax_ref: "TX-1" },
   escrow: {
     psp_intent_id: pspId,
-    currency: "USD" as const,
-    gross_cents: gross,
-    splits: [{ merchant_id: "m_1", share_cents: share, fee_bps: 500 }],
+    currency: "USD",
+    gross_cents: int(gross),
+    splits: [{ merchant_id: "m_1", share_cents: int(share), fee_bps: int(500) }],
     receipt_blob: null,
   },
   approval_gate: null,
-  meta: { last_corr_id: corr, turn_seq: seq },
+  meta: { last_corr_id: corr, turn_seq: int(seq) },
 });
 
-const mutateSendCancelSend = (target: string) => [
-  { kind: "Mutate" as const },
-  { kind: "Send" as const, target },
-  { kind: "Cancel" as const },
-  { kind: "Send" as const },
+const mutateSendCancelSend = (target: string): readonly { readonly kind: Effect["kind"]; readonly target?: string }[] => [
+  { kind: "Mutate" },
+  { kind: "Send", target },
+  { kind: "Cancel" },
+  { kind: "Send" },
 ];
 
 export const highValueApprovalFixture = () => ({
@@ -31,7 +39,7 @@ export const highValueApprovalFixture = () => ({
   state: orderState("reserved", "acct_9", "", 150_000, 142_500, "corr_1", 2),
   message: "stripe_intent_ready" as const,
   payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
-  prefetched: { risk: { items: [] }, policy: { items: [] } },
+  prefetched: { risk: { items: EMPTY_RISK_ROWS }, policy: { items: EMPTY_POLICY_ROWS } },
   expectEffects: mutateSendCancelSend("topic.escrow_event"),
 });
 
@@ -41,8 +49,15 @@ export const v1CheckoutFixture = () => ({
   schemaVer: 1,
   state: null,
   message: "checkout_submitted" as const,
-  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
-  prefetched: { risk: { items: [{ account_id: "acct_1", blocked: 0, manual_review: 0, tier: "standard", row_epoch: 1 }] } },
+  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: int(10_000) },
+  prefetched: {
+    risk: {
+      items: [
+        { account_id: "acct_1", blocked: int(0), manual_review: int(0), tier: "standard", row_epoch: int(1) },
+      ] satisfies readonly Views["buyer_risk_profile"]["row"][],
+    },
+  },
   expectEffects: mutateSendCancelSend("ledger.reserve"),
 });
```

```diff
--- a/examples/escrow-system/scenarios/escrow_e2e.ts
+++ b/examples/escrow-system/scenarios/escrow_e2e.ts
@@ -1,5 +1,8 @@
 import { int, scenario } from "@capcli/sdk";
 
+const STRIPE_CAPTURE_OK = { id: "pi_sim_100", status: "succeeded" };
+const STRIPE_INTENT_OK = { id: "pi_sim_100", client_secret: "sk_test_sim_secret" };
+
 const checkoutOrder = (orderId: string, grossCents: number) => ({
   order_id: orderId,
   buyer_account_id: "acct_1",
@@ -38,13 +41,14 @@ export default scenario("escrow_lifecycle_full")
 
     t.mockIoSequence("stripe", "capture", [
       { status: 429, headers: { "retry-after": "5" } },
-      { status: 200, body: { id: "pi_sim_100", status: "succeeded" } },
+      { status: 200, body: STRIPE_CAPTURE_OK },
     ]);
     t.emit("escrow_order:ord_429.checkout_submitted", checkoutOrder("ord_429", 18_000));
     await t.drain();
     t.assertCell("escrow_order", "ord_429", (st) => st?.status === "reserved");
     t.advanceClockMs(5_001);
     await t.drain();
     t.assertCell("escrow_order", "ord_429", (st) => st?.status === "captured");
+    t.mockIo("stripe", "capture", STRIPE_CAPTURE_OK);
 
     t.mockIoFault("stripe", "create_intent", { kind: "timeout_post_egress" });
     t.emit("escrow_order:ord_amb.checkout_submitted", checkoutOrder("ord_amb", 19_000));
@@ -55,6 +59,7 @@ export default scenario("escrow_lifecycle_full")
     t.reconcileIo("stripe", "create_intent", "ok", { id: "pi_amb_1", client_secret: "sk_test_amb" });
     await t.drain();
     t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "captured");
+    t.mockIo("stripe", "create_intent", STRIPE_INTENT_OK);
 
     t.mockIo("stripe", "create_intent", { id: "pi_wh_1", client_secret: "sk_test_wh" });
     t.emit("escrow_order:ord_wh.checkout_submitted", checkoutOrder("ord_wh", 12_000));
```

(Apply the **second** `turns.ts` diff—it supersedes the first with zero `as` casts.)

Wait—one extra sanity check: in `fraudRefundFixture` at the bottom of `turns.ts`, its `expectEffects` array still uses `as const` per element, which matches `index.ts`; leave untouched unless you want a typed `const` helper (doesn't justify churn).

Say `next` for **Part 3/3**.


### Part 3/3 — Docs Drift Sync & Upstream `packages/*` Root-Cause Checklist

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -47,7 +47,7 @@
 
 No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/surface` (`Surface`); `status --caps` and `inspect <cell> --turns` project over `registry.json` × live state × journal through the same `@dyffr` baseline codec, while `inspect <cell>`, `inspect <turn_id>`, and `inspect <corr>` remain static registry/journal drills. The `capcli` implementation ships as seven decoupled Bun workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/surface`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` is the zero-dependency root contracts package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), `packages/contracts` holds solely the four user-augmentable Eden map interfaces (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`) shadowed by generated `contracts.d.ts`, and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/surface` consumes `@dyffr/{codec,contracts,merkle,viewsig}` and `packages/cli` consumes `@dyffr/{cli,contracts,mcp}` (zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`) inside the Daemon boundary; `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
 
 ### Threat Model (Two Isolation Zones)
@@ -63,7 +63,7 @@
    - `CAPCLI_STATE_DIR` overrides the `.capcli/` root (defaulting to `./.capcli`; recommended on local container NVMe/tmpfs outside Git bind mounts so SQLite `-wal`/`-shm` avoid VirtioFS/NFS locking bugs and UID collisions).
    - `<state>/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
    - `<state>/public/` (`bundles/` local cache hydrated from `capcli.db`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
-   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` pinning shared-host `unix://` connections; single-tenant containers authenticate via bearer/mTLS without multi-UID host friction). `VaultRef`s (`vault://*`) and optional `CAPCLI_MASTER_KEY` resolve declaratively from env/mounted secret files (`CAPCLI_VAULT_*` / `/run/secrets/*`) or host secret store. `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` pinning shared-host `unix://` connections; single-tenant containers authenticate via bearer/mTLS without multi-UID host friction). `VaultRef`s (`vault://*`) and optional `CAPCLI_MASTER_KEY` resolve declaratively from env/mounted secret files (`CAPCLI_SECRET_*` / `/run/secrets/*`) or host secret store. `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -78,7 +78,7 @@
   → Effect[]
 ```
 
-- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
+- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true` and `"noUncheckedIndexedAccess": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
 - **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).summary(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`); `.doc(text)` is required — builder throws if absent; `.summary(text)` is optional — using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Engine/Governance via zero-codegen JSON Schema evaluation. The `partitioned(by)` literal is carried in the builder type: `.build()` is `never` unless the state schema or at least one message payload schema declares the `by` field. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary, including the graph check for partition keys the static type cannot prove.
 - **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` (and return updated declarations over RPC to client worktrees). Multi-cell systems type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
@@ -295,7 +295,7 @@
 capcli/
 └── packages/
     ├── protocol/                    # 0 deps: single static root contract package (wire, schema, cell, resource, scenario, system, engine, governance, SSOT constants & flags)
-    ├── contracts/                   # 0 deps: minimal 4-interface Eden surface (CellMessages, TopicMessages, IoOperations, Views) shadowed by contracts.d.ts
+    ├── contracts/                   # 0 deps: minimal 5-interface Eden surface (CellMessages, CellStates, TopicMessages, IoOperations, Views) shadowed by contracts.d.ts
     ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
```

*(Also update line 47's prose `"four user-augmentable Eden map interfaces (CellMessages, TopicMessages, IoOperations, Views)"` → `"five user-augmentable Eden map interfaces (CellMessages, CellStates, TopicMessages, IoOperations, Views)"` in the same hunk.)*

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -115,6 +115,7 @@
     "moduleResolution": "bundler",
     "strict": true,
     "exactOptionalPropertyTypes": true,
+    "noUncheckedIndexedAccess": true,
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
@@ -152,16 +153,16 @@
 export function computePlatformSplits(
   grossCents: number,
   merchants: readonly MerchantShareInput[],
   platformFeeBps = 500
 ): ComputedSplit[] {
-  if (grossCents <= 0 || merchants.length === 0) return [];
+  if (!Number.isSafeInteger(grossCents) || grossCents <= 0 || !Number.isSafeInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > 10_000 || merchants.length === 0) return [];
 
   const netPool = Math.floor((grossCents * (10_000 - platformFeeBps)) / 10_000);
   let allocated = 0;
   return merchants.map((m, idx) => {
     const isLast = idx === merchants.length - 1;
     const share = isLast ? netPool - allocated : Math.floor((netPool * m.bps) / 10_000);
     allocated += share;
     return {
       merchant_id: m.merchant_id,
       share_cents: share,
       fee_bps: platformFeeBps,
     };
   });
 }
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -280,27 +281,27 @@
 -- @key order_id
 -- @priority risk_rank
 -- @optional status_filter
-SELECT
-  partition_key AS order_id,
-  CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
-  json_extract(json_state, '$.status') AS status,
-  json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
-  CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
-  state_epoch AS row_epoch
-FROM cells
-WHERE cell_type = 'escrow_order'
-  AND deleted_at IS NULL
-  AND (:scope_key = '*' OR scope_key = :scope_key)
-  AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
-  AND (
-    :cursor_priority IS NULL
-    OR :cursor IS NULL
-    OR (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) < :cursor_priority
-    OR (
-      (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) = :cursor_priority
-      AND partition_key > :cursor
-    )
-  )
-ORDER BY risk_rank DESC, partition_key ASC
+WITH ranked AS (
+  SELECT
+    partition_key AS order_id,
+    CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
+    json_extract(json_state, '$.status') AS status,
+    json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
+    CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
+    state_epoch AS row_epoch
+  FROM cells
+  WHERE cell_type = 'escrow_order'
+    AND deleted_at IS NULL
+    AND (:scope_key = '*' OR scope_key = :scope_key)
+    AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
+)
+SELECT order_id, risk_rank, status, buyer_account_id, gross_cents, row_epoch
+FROM ranked
+WHERE (
+  :cursor_priority IS NULL
+  OR :cursor IS NULL
+  OR risk_rank < :cursor_priority
+  OR (risk_rank = :cursor_priority AND order_id > :cursor)
+)
+ORDER BY risk_rank DESC, order_id ASC
 LIMIT :limit;
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -540,7 +541,10 @@
   stripe_intent_ready: {
     schema: s.ioReply('stripe', 'create_intent'),
     prefetch: {
-      risk: ['buyer_risk_profile', (_p: unknown, state: { buyer: { account_id: string } } | null) => ({ account_id: state?.buyer.account_id ?? '*' })],
+      risk: [
+        'buyer_risk_profile',
+        (_p: CellMessages['escrow_order.stripe_intent_ready'], state: CellStates['escrow_order'] | null) => ({ account_id: state?.buyer.account_id ?? '' }),
+      ],
     },
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -807,3 +811,3 @@
-  .fixtures(escrowOrderFixtures)
+  .fixtures((f) => [f.turn(highValueApprovalFixture()), f.turn(v1CheckoutFixture())])
   .build();
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -814,8 +818,12 @@
 
 ```ts
-export const escrowOrderFixtures = (f: { turn: (spec: never) => never }) => [
-  f.turn({
+import type { Views } from '@capcli/contracts';
+import { int } from '@capcli/sdk';
+
+const EMPTY_RISK: readonly Views['buyer_risk_profile']['row'][] = [];
+
+export const highValueApprovalFixture = () => ({
     name: 'high_value_parks_at_approval_gate',
     golden: true,
     state: {
@@ -825,29 +833,27 @@
         psp_intent_id: '',
         currency: 'USD' as const,
-        gross_cents: 150_000,
-        splits: [{ merchant_id: 'm_1', share_cents: 142_500, fee_bps: 500 }],
+        gross_cents: int(150_000),
+        splits: [{ merchant_id: 'm_1', share_cents: int(142_500), fee_bps: int(500) }],
         receipt_blob: null,
       },
       approval_gate: null,
-      meta: { last_corr_id: 'corr_1', turn_seq: 2 },
+      meta: { last_corr_id: 'corr_1', turn_seq: int(2) },
     },
     message: 'stripe_intent_ready' as const,
     payload: { ok: true as const, data: { id: 'pi_999', client_secret: 'sk_test_999' } },
-    prefetched: { risk: { items: [] } },
+    prefetched: { risk: { items: EMPTY_RISK } },
     expectEffects: [
       { kind: 'Mutate' as const },
       { kind: 'Send' as const, target: 'topic.escrow_event' },
       { kind: 'Cancel' as const },
       { kind: 'Send' as const },
     ],
-  }),
-  f.turn({
+});
+
+export const v1CheckoutFixture = () => ({
     name: 'v1_checkout_upcasts_to_v2',
     golden: true,
     schemaVer: 1,
     state: null,
     message: 'checkout_submitted' as const,
-    payload: { order_id: 'ord_v1', buyer_id: 'acct_1', gross_cents: 10_000 },
-    prefetched: { risk: { items: [] } },
+    payload: { order_id: 'ord_v1', buyer_id: 'acct_1', gross_cents: int(10_000) },
+    prefetched: { risk: { items: EMPTY_RISK } },
     expectEffects: [{ kind: 'Mutate' as const }, { kind: 'Cancel' as const }, { kind: 'Send' as const }],
-  }),
-];
+});
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -1066,8 +1068,8 @@
 printf 'sk_live_xxx' | capcli permit secret set vault://stripe_sk
-export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
-export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
+export CAPCLI_SECRET_STRIPE_WHSEC="whsec_xxx"
+export CAPCLI_SECRET_SLACK_BOT_TOKEN="xoxb_xxx"
 capcli permit secret reload
 
 # 2b. Verify first: pre-apply, the staged bundle registry seeds known rights; unknown rights reject at grant
@@ -1076,7 +1078,7 @@
 # 3. Grant attenuated agent Permit scoped to tenant_acme (deliberately omits approve:escrow.high_value)
 capcli permit grant \
   --principal agent \
   --scope-key tenant_acme \
-  --budget 500 \
+  --turn-budget 500 \
   --rights "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns"
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -1160,7 +1162,6 @@
 capcli status --drift
 # escrow_order  v1 → v2 (schema_ver +1, +5 handles, +2 fixtures)
 # ledger        unchanged
-(removed: `status --drift` compares candidate vs active `RegistryJson` only.)
 ```

*(Also add `import type { CellMessages, CellStates } from '@capcli/contracts';` at the top of the `schema.ts` snippet in `docs/capcli.demo.md`, and run a docs sync pass on `ledger.ts`/`stripe.ts`/`risk_policy_current.sql`/`fraud_flagged` if `demo.md` is meant to mirror `examples/` 1:1.)*

---

### Upstream Root-Cause Checklist (Missing `packages/*` — send those files if you want exact diffs)

1. **`packages/protocol/src/resource.types.ts` + `wire.types.ts`:**
   * Convert `IoReply<T>` from flat optional bag to discriminated union: `{ readonly ok: true; readonly data: T; readonly http_status?: number; readonly io_id?: string } | { readonly ok: false; readonly error_code: string; readonly http_status?: number; readonly io_id?: string }`.
   * Export branded `BlobRef` (`blob://${string}`) and optional `Ref<TCell extends string>`.
2. **`packages/sdk/src/schema.core.ts` + `builder.types.ts` + `cell.core.ts` + `index.ts`:**
   * Add `s.discriminatedUnion(key, variants)` so actors drop flat nullable bags (`escrow | null`, `hold_id | null`).
   * Fix `s.string()` / `s.int()` return typing so consumers stop writing `const str: SchemaDef<string> = s.string()`.
   * Infer `(payload, state)` inside `.messages({ m: { prefetch: ... } })` directly from `schema` + `stateSchema`—kills `_p: unknown`.
   * Narrow `views` per message to declared `prefetch` keys and type `views.<k>.items` from `Views[viewId]["row"][]`—kills `JcsRow`, `readBuyerRisk`, and `views.policy?.items[0]`.
   * Export `CellContextOf<TCell>` / `AwaitOpts` / `FixtureBuilder` so split directory cells (`saga.ts`, `logic.ts`, `fixtures/turns.ts`) delete all hand-rolled `ctx` mirrors and `as const` hacks.
   * Make `f.turn` enforce `Int` branding and separate `f.subscribe` from `f.turn`.
   * Accept `precondition?: SignalPrecondition | undefined` in `awaitSend` (deletes `...(precondition !== undefined ? { precondition } : {})`).
   * Constrain `scenario().assertCell` on singletons (omit or lock key to `"_singleton"`) and scope `mockIoSequence`/`mockIoFault` per block or reset on `drain`.
3. **`packages/governance/src/contracts.core.ts` + `ast-purity.core.ts`:**
   * Preserve SQL nullability (`escrow_queue.row.gross_cents: Int | null`), enum unions (`status`, `tier`), and `0 | 1` boolean literals in emitted `Views` (`contracts.d.ts`).
   * Emit pagination keys (`limit?: Int; cursor?: string | null; cursor_priority?: Int | null`) in `Views.*.params` (or intersect them cleanly in `scenario`/`query` contracts).
   * Preserve `s.ref<TCell>` / `BlobRef` brands in `CellMessages` / `CellStates`, and emit `WebhookPayloads` for `t.injectWebhook`.
   * Reject `.map()` / dynamic spread expressions inside `cell()` builder args in `ast-purity.core.ts` to match spec.
4. **`packages/engine/src/dispatch.wire.ts` + `permit.wire.ts`:**
   * Enforce `payload[manifest.partition_by] === ctx.partitionKey` at Admission Gate—deletes all 7 manual `partition_key_mismatch` guards.
   * Confirm whether `permit.wire.ts` reads `CAPCLI_SECRET_*` (as `e2e.sh` proves) or `CAPCLI_VAULT_*`, and lock one prefix everywhere.
5. **`packages/surface/src/scaffold.core.ts`:**
   * Emit `"noUncheckedIndexedAccess": true` in generated user `tsconfig.json`.

**Done (3/3).** Paste `packages/sdk/src/{schema,cell}.core.ts`, `packages/protocol/src/resource.types.ts`, or `packages/governance/src/contracts.core.ts` if you want surgical diffs on the SDK/Engine root causes next.



**`x = 4` parts** (strict bottom-up layer order, zero backward-compat shims, zero aliasing, strict `{types,core,wire,adapter}.ts` separation, `isolatedDeclarations` + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess` clean):

* **Part 1/4 (below):** `packages/protocol` — SSOT `RESERVED_VIEW_PARAMS`, discriminated `IoReply<T>`, strict `CellViewSlot.one()` + required `timeoutPayload`, `RegistryViewColumn` nullability/values, discriminated `ReconcileIoInput`, shared `rankApprovalGateMessage`, admission `partition_key_mismatch` inside `resolveCellPartitionKeyCore`, real `view_id` in `toPrefetchedViewsMapCore`.
* **Part 2/4:** `packages/sdk` — strict contravariant `PrefetchFn`, real `schema -> prefetch` inference, delete `IntToNumber<T>`, typed `CellRight`, strict `reconcileIo`, export `CellContext`/`CellViewSlot`/`CellFixtureTurn`, fail-loud `timeoutPayload`, `views.<k>.one()`.
* **Part 3/4:** `packages/engine` + `packages/governance` — fix `t.query` dropping `limit`/`cursor`, boolean view params coerced to `null`, `reconcileAmbiguousIo` dropping `error_code`, HTTP 204 daemon brick, topic quarantine blast radius, `WITH` CTE parser, `schemaLookupAt` nullability/enum preservation, `contracts-dts.core.ts` double-`undefined` & nullability/enum emission, `ast-alias.core.ts` `as const`/paren bypass + `.map()` builder ban, delete duplicate `gateRank`/`RESERVED_*_PARAMS`/`{ entries }` shim.
* **Part 4/4:** `packages/surface` + `packages/cli` + fixing the 2 `ast_purity` collisions in `examples/` (`buyer_profile.ts`, `turns.ts`), kill `stdio.adapter.ts:unknown`, `asSqlRecord`, `permit != null`, `satisfies` noise, complete `DOMAIN_HTTP_STATUS`, remove `as const` in `scaffold.core.ts`, pass real `view_id` map in `actions.wire.ts`. *(Dedicated commit note for deleting the 4-layer `surface` pass-through wrapper files.)*

---

### Part 1/4 — `packages/protocol`

```diff
--- a/packages/protocol/src/limits.types.ts
+++ b/packages/protocol/src/limits.types.ts
@@ -94,6 +94,8 @@ export const SYSTEM_MANIFEST_VERSION = "1" as const;
 
 export const AWAITING_APPROVAL_STATUS = "awaiting_approval";
 
+export const RESERVED_VIEW_PARAMS: readonly string[] = Object.freeze(["scope_key", "cursor", "cursor_priority", "cut_key", "limit"]);
+
 export const ARCHIVE_LIMITS: Readonly<{
   readonly MAX_FILES: 1_024;
   readonly MAX_BYTES: 8_388_608;
```

```diff
--- a/packages/protocol/src/resource.types.ts
+++ b/packages/protocol/src/resource.types.ts
@@ -67,15 +67,15 @@ export interface ResourceSpec {
 
 export type IoReply<TData = JcsValue> =
   | {
       readonly ok: true;
-      readonly data?: TData | undefined;
+      readonly data: TData;
       readonly error_code?: undefined;
       readonly http_status?: number | undefined;
       readonly io_id?: string | undefined;
     }
   | {
       readonly ok: false;
       readonly data?: undefined;
-      readonly error_code?: string | undefined;
+      readonly error_code: string;
       readonly http_status?: number | undefined;
       readonly io_id?: string | undefined;
     };
```

```diff
--- a/packages/protocol/src/schema-validate.core.ts
+++ b/packages/protocol/src/schema-validate.core.ts
@@ -47,12 +47,17 @@ const validateIoReply = (
   if (Object.hasOwn(value, "__proto__")) return [`${path}.__proto__: forbidden key`];
   const errs = ioReplyScalarErrs(value, path);
   for (const k of Object.keys(value)) if (!IO_REPLY_KEYS.includes(k)) errs.push(`${path}.${k}: unexpected io_reply field`);
-  if (value["ok"] === false && value["data"] !== undefined) errs.push(`${path}.data: io_reply ok:false must not carry data`);
-  if (value["ok"] === true && value["error_code"] !== undefined)
-    errs.push(`${path}.error_code: io_reply ok:true must not carry error_code`);
-  const resSchema = value["ok"] === true ? resolveIoRes?.(node.resource, node.op) : undefined;
-  if (resSchema !== undefined) errs.push(...validateAt(resSchema, value["data"] ?? null, `${path}.data`, resolveIoRes));
+  if (value["ok"] === true) {
+    if (!Object.hasOwn(value, "data")) errs.push(`${path}.data: io_reply ok:true requires data`);
+    if (value["error_code"] !== undefined) errs.push(`${path}.error_code: io_reply ok:true must not carry error_code`);
+    const resSchema = resolveIoRes?.(node.resource, node.op);
+    if (resSchema !== undefined && Object.hasOwn(value, "data")) {
+      errs.push(...validateAt(resSchema, value["data"] ?? null, `${path}.data`, resolveIoRes));
+    }
+  } else if (value["ok"] === false) {
+    if (value["data"] !== undefined) errs.push(`${path}.data: io_reply ok:false must not carry data`);
+    if (typeof value["error_code"] !== "string" || value["error_code"].length === 0)
+      errs.push(`${path}.error_code: io_reply ok:false requires non-empty error_code`);
+  }
   return errs;
 };
```

```diff
--- a/packages/protocol/src/cell.types.ts
+++ b/packages/protocol/src/cell.types.ts
@@ -70,6 +70,7 @@ export type EffectLike = Effect | readonly Effect[] | false | null | undefined;
 
 export interface CellViewSlot<TRow extends object = JcsObject> {
   readonly items: readonly TRow[];
+  readonly one: () => TRow | undefined;
   readonly fence: () => ViewFenceSpec;
 }
 
@@ -86,7 +87,7 @@ export interface CellTimeoutSpec<TSelfTarget extends string = string, TTimeoutPa
   readonly timeoutSlot: string;
   readonly timeoutMs: number;
   readonly onTimeout: TSelfTarget;
-  readonly timeoutPayload?: TTimeoutPayload | undefined;
+  readonly timeoutPayload: TTimeoutPayload;
 }
 
 export interface CellNoTimeoutSpec {
```

```diff
--- a/packages/protocol/src/system.types.ts
+++ b/packages/protocol/src/system.types.ts
@@ -134,6 +134,8 @@ export interface RegistryViewColumn {
   readonly name: string;
   readonly type: "string" | "int" | "number" | "boolean" | "json";
   readonly field_class: "key" | "identity" | "semantic" | "volatile" | "secret" | "noise";
+  readonly nullable?: boolean | undefined;
+  readonly values?: readonly (string | number | boolean)[] | undefined;
 }
 
 export interface RegistryViewParam {
```

```diff
--- a/packages/protocol/src/engine.types.ts
+++ b/packages/protocol/src/engine.types.ts
@@ -101,11 +101,9 @@ export interface IoExecutionResult {
   readonly reply_payload?: IoReply | undefined;
 }
 
-export interface ReconcileIoInput {
-  readonly ioId: string;
-  readonly resolution: "ok" | "fail";
-  readonly payload?: JcsValue | undefined;
-}
+export type ReconcileIoInput =
+  | { readonly ioId: string; readonly resolution: "ok"; readonly payload?: JcsValue | undefined }
+  | { readonly ioId: string; readonly resolution: "fail"; readonly errorCode?: DiagnosticCode | undefined };
 
 export interface WebhookIngressInput {
   readonly headers: Readonly<Record<string, string>>;
```

```diff
--- a/packages/protocol/src/grammar.core.ts
+++ b/packages/protocol/src/grammar.core.ts
@@ -1,8 +1,9 @@
-import type { CellConcurrency } from "./cell.types.js";
+import type { CellConcurrency, CellMessageManifest, TransitionPair } from "./cell.types.js";
 import { createCapcliErrorCore } from "./errors.core.js";
 import { canonicalizeJcsCore } from "./jcs.core.js";
+import { AWAITING_APPROVAL_STATUS } from "./limits.types.js";
 import { ENTITY_ID_RE, TOPIC_RE } from "./patterns.types.js";
-import { assertEntityIdCore, isPartitionKeyCore, isPlainObjectCore } from "./primitives.core.js";
+import { assertEntityIdCore, hasOwnCore, isPartitionKeyCore, isPlainObjectCore } from "./primitives.core.js";
 import type { JcsObject, JcsValue, ParsedSignalTarget, TurnViewData } from "./wire.types.js";
 
 export function parseCellRefCore(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
@@ -57,24 +58,42 @@ export function extractPartitionKeyFromPayloadCore(concurrency: CellConcurrency,
 export function resolveCellPartitionKeyCore(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string {
   if (concurrency.mode === "stateless") return "_stateless";
   if (concurrency.mode === "singleton") return "_singleton";
+  const rawPayloadKey =
+    isPlainObjectCore(payload) && hasOwnCore(payload, concurrency.partition_by) ? payload[concurrency.partition_by] : undefined;
   if (explicitKey !== undefined) {
     if (!isPartitionKeyCore(explicitKey))
       throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid partition key ${JSON.stringify(explicitKey)}`);
+    if ((typeof rawPayloadKey === "string" || typeof rawPayloadKey === "number") && String(rawPayloadKey) !== explicitKey)
+      throw createCapcliErrorCore(
+        "E_CONTRACT_VIOLATION",
+        `partition_key_mismatch: target key ${JSON.stringify(explicitKey)} != payload.${concurrency.partition_by}`,
+      );
     return explicitKey;
   }
   const key = isPlainObjectCore(payload) ? extractPartitionKeyFromPayloadCore(concurrency, payload) : undefined;
   if (key === undefined)
     throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `missing partition key ${JSON.stringify(concurrency.partition_by)}`);
   return key;
 }
 
+export function rankApprovalGateMessageCore(
+  name: string,
+  spec: CellMessageManifest,
+  transitions: readonly TransitionPair[],
+): number {
+  const hasGateId = spec.schema.kind === "object" && hasOwnCore(spec.schema.properties, "gate_id");
+  const fromGate = transitions.some(([from]) => from === AWAITING_APPROVAL_STATUS);
+  if (name === "approve") return 4;
+  if (hasGateId && fromGate) return 3;
+  if (hasGateId) return 2;
+  if (fromGate) return 1;
+  return spec.require_right?.startsWith("approve:") ? 0 : -1;
+}
+
 export function toPrefetchedViewsMapCore(
   prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
   sha256Hex: (text: string) => string,
+  viewIds?: Readonly<Record<string, string>>,
 ): Readonly<Record<string, TurnViewData>> {
   if (prefetched === undefined) return Object.freeze({});
   return Object.freeze(
     Object.fromEntries(
       Object.entries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
         assertEntityIdCore(slot, "prefetched view slot"),
         Object.freeze({
           items: data.items,
           result_sha256: sha256Hex(canonicalizeJcsCore({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
-          view_id: slot,
+          view_id: viewIds?.[slot] ?? slot,
           params: Object.freeze({}),
         }),
       ]),
```

```diff
--- a/packages/protocol/src/protocol-net.wire.ts
+++ b/packages/protocol/src/protocol-net.wire.ts
@@ -4,7 +4,7 @@ import { concatBytesCore, encodeBase64Pure } from "./bytes.core.js";
 import type { CellConcurrency } from "./cell.types.js";
 import { getDotPathCore } from "./dot-path.core.js";
 import { extractPartitionKeyFromPayloadCore, parseCellRefCore, parseSignalTargetCore } from "./grammar.core.js";
-import { parseTargetPrefixCore, resolveCellPartitionKeyCore, toPrefetchedViewsMapCore } from "./grammar.core.js";
+import { parseTargetPrefixCore, rankApprovalGateMessageCore, resolveCellPartitionKeyCore, toPrefetchedViewsMapCore } from "./grammar.core.js";
 import { parseRootConfig, parseSystemManifest } from "./manifest.core.js";
 import type { SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
 import type { ResourceSpec } from "./resource.types.js";
@@ -12,7 +12,7 @@ import { assertSafeEgressUrl, isBlockedIp } from "./ssrf.core.js";
 import type { CapcliRootConfig, SystemManifest } from "./system.types.js";
 import { parseBindAddr } from "./url.core.js";
 import { validateResourceSpec } from "./validators.core.js";
 import { decodePrecondition, decodeViewFence, decodeViewFenceWindow } from "./wire-decode.core.js";
 import type { JcsObject, JcsValue, LookupResult, ParsedSignalTarget, PreconditionDecodeOpts } from "./wire.types.js";
 import type { SignalPrecondition, TurnViewData, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";
+import type { CellMessageManifest, TransitionPair } from "./cell.types.js";
@@ -78,10 +78,15 @@ export function resolveCellPartitionKey(concurrency: CellConcurrency, payload: J
   return resolveCellPartitionKeyCore(concurrency, payload, explicitKey);
 }
 
+export function rankApprovalGateMessage(name: string, spec: CellMessageManifest, transitions: readonly TransitionPair[]): number {
+  return rankApprovalGateMessageCore(name, spec, transitions);
+}
+
 export function toPrefetchedViewsMap(
   prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
   sha256Hex: (text: string) => string,
+  viewIds?: Readonly<Record<string, string>>,
 ): Readonly<Record<string, TurnViewData>> {
-  return toPrefetchedViewsMapCore(prefetched, sha256Hex);
+  return toPrefetchedViewsMapCore(prefetched, sha256Hex, viewIds);
 }
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -23,7 +23,7 @@ export {
   DEFAULT_SYSTEM_BLOBS,
   DEFAULT_SYSTEM_LIMITS,
 } from "./limits.types.js";
-export { FROZEN_LIMITS, SYSTEM_MANIFEST_VERSION, TOKEN_CAGE } from "./limits.types.js";
+export { FROZEN_LIMITS, RESERVED_VIEW_PARAMS, SYSTEM_MANIFEST_VERSION, TOKEN_CAGE } from "./limits.types.js";
 export { CRLF_RE, ENTITY_ID_RE, FIELD_PATH_RE, SHA256_HEX_RE, SNAPSHOT_ID_RE } from "./patterns.types.js";
 export { assertBundleSha64, assertEntityId, assertFieldPath, assertSafeRelativePath, assertSha256Hex } from "./protocol-core.wire.js";
 export { assertSnapshotId, assertStrictJcs, canonicalizeJcs, cmpLex, coerceCliFlagValue } from "./protocol-core.wire.js";
@@ -47,7 +47,7 @@ export { decodeViewFenceCore, decodeViewFenceWindowCore, encodeBase64PureCore }
 export { extractPartitionKeyFromPayload, getDotPath, isBlockedIpCore, normalizeArchiveEntriesCore } from "./protocol-net.wire.js";
 export { parseBindAddrCore, parseCellRef, parseRootConfigCore, parseSignalTarget, parseSystemManifestCore } from "./protocol-net.wire.js";
-export { parseTargetPrefix, resolveCellPartitionKey, stripBearerPrefix, toPrefetchedViewsMap } from "./protocol-net.wire.js";
+export { parseTargetPrefix, rankApprovalGateMessage, resolveCellPartitionKey, stripBearerPrefix, toPrefetchedViewsMap } from "./protocol-net.wire.js";
```

Say `next` for **Part 2/4 (`packages/sdk`)**.


### Part 2/4 — `packages/sdk`

```diff
--- a/packages/sdk/src/builder.phase.types.ts
+++ b/packages/sdk/src/builder.phase.types.ts
@@ -4,7 +4,6 @@ import type {
   CellMode,
   CellTurnHandlerArgs,
   CellViewSlot,
   EffectLike,
-  Int,
   JcsObject,
   JcsValue,
   SchemaDef,
@@ -38,6 +37,11 @@ export type ContractCellId = Exclude<keyof CellStates, "_unaugmented"> extends n
   ? string
   : Exclude<keyof CellStates, "_unaugmented"> & string;
 
+export type TypedCellRight =
+  | `emit:${keyof ContractSendMap & string}`
+  | { readonly [R in keyof ContractIoMap & string]: `io:${R}.${keyof ContractIoMap[R] & string}` }[keyof ContractIoMap & string]
+  | `view:${keyof ContractViewsMap & string}`;
+
 export type EmptyViews = Readonly<Record<never, CellViewSlot>>;
 
 export type ViewRowOf<TViewName extends string> = TViewName extends keyof ContractViewsMap ? ContractViewsMap[TViewName]["row"] : JcsObject;
@@ -64,11 +68,7 @@ export interface MessageUpcastBuilder<TPayload> {
   readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep<TPayload>;
 }
 
-export type MessagePayloadBound = object | string | number | boolean | bigint | symbol | null | undefined;
-
-export type PrefetchFn<TPayload, TState, TParams extends object = JcsObject> = {
-  fn(payload: TPayload, state: TState | null): TParams;
-}["fn"];
+export type PrefetchFn<TPayload, TState, TParams extends object = JcsObject> = (payload: TPayload, state: TState | null) => TParams;
 
 export type PrefetchSlotEntry<
   TPayload,
@@ -86,13 +86,13 @@ export interface CellMessageSpecBase {
   readonly requireClean?: boolean | undefined;
   readonly requireRight?: string | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
-  readonly upcast?: { fn(u: MessageUpcastBuilder<never>): MessageUpcastStep }["fn"] | undefined;
+  readonly upcast?: ((u: MessageUpcastBuilder<never>) => MessageUpcastStep) | undefined;
 }
 
 export interface CellMessageSpec<TPayload, TState = JcsValue> extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
   readonly schema: SchemaDef<TPayload>;
   readonly prefetch?: Readonly<Record<string, PrefetchSlotAny<TPayload, TState>>> | undefined;
-  readonly upcast?: { fn(u: MessageUpcastBuilder<TPayload>): MessageUpcastStep<TPayload> }["fn"] | undefined;
+  readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep<TPayload>) | undefined;
 }
 
 export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
@@ -155,14 +155,6 @@ export type InferFixturePrefetch<TSpec> = TSpec extends {
   ? { readonly [K in keyof TPrefetch]?: { readonly items: readonly ViewRowOf<TPrefetch[K][0]>[] } }
   : Readonly<Record<string, { readonly items: readonly JcsObject[] }>>;
 
-export type IntToNumber<T> = T extends Int
-  ? number
-  : T extends readonly (infer U)[]
-    ? readonly IntToNumber<U>[]
-    : T extends object
-      ? { readonly [K in keyof T]: IntToNumber<T[K]> }
-      : T;
-
 export interface FixtureFactory<
   TMode extends CellMode,
   TState,
@@ -174,15 +166,15 @@ export interface FixtureFactory<
     const TSchemaVer extends number | undefined = undefined,
   >(
     spec: CellFixtureTurn<
-      TSchemaVer extends number ? JcsValue : TMode extends "stateless" ? null : IntToNumber<TState>,
+      TSchemaVer extends number ? JcsValue : TMode extends "stateless" ? null : TState,
       TMsg,
       TSchemaVer extends number
         ? JcsValue
         : TMsg extends keyof TMsgs
-          ? IntToNumber<InferMessagePayload<TMsgs[TMsg]>>
+          ? InferMessagePayload<TMsgs[TMsg]>
           : TMsg extends keyof TSubs
-            ? IntToNumber<InferMessagePayload<TSubs[TMsg]>>
+            ? InferMessagePayload<TSubs[TMsg]>
             : never,
       TMsg extends keyof TMsgs
-        ? IntToNumber<InferFixturePrefetch<TMsgs[TMsg]>>
+        ? InferFixturePrefetch<TMsgs[TMsg]>
         : Readonly<Record<string, { readonly items: readonly JcsObject[] }>>
     > & { readonly schemaVer?: TSchemaVer | undefined },
   ) => CellFixtureTurn;
```

```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -2,7 +2,6 @@ import type {
   BuiltCellModule,
   CellFixtureTurn,
   CellMode,
-  CellRight,
   CellViewSlot,
   InferSchema,
   Int,
@@ -16,7 +15,6 @@ import type {
   CellBuildPhase,
   CellHandlersMap,
   CellMessageShape,
-  CellMessageSpec,
   CellSubscribeShape,
   CellSubscribeSpec,
   ContractCellId,
@@ -24,13 +22,16 @@ import type {
   ContractIoRes,
   EmptyViews,
   FixtureFactory,
+  InferMessagePayload,
   InitialCellPhase,
-  MessagePayloadBound,
+  MessageUpcastBuilder,
+  MessageUpcastStep,
   PartitionKeyIn,
   PartitionKeyInMessages,
   PrefetchMap,
+  PrefetchSlotAny,
   SchemaNodeCarrier,
   SetPhase,
   StateConfigBuilder,
   TopicKey,
+  TypedCellRight,
   ViewRowOf,
 } from "./builder.phase.types.js";
@@ -85,7 +86,7 @@ export interface CellBuilder<
   readonly supersedes: (cellId: string) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
   readonly retired: () => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
   readonly limits: (limits: CellLimitsInput) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
-  readonly rights: (rights: readonly CellRight[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
+  readonly rights: (rights: readonly TypedCellRight[]) => CellBuilder<TCellId, TMode, TState, TMsgs, TSubs, TViews, TPhase, TPartitionBy>;
   readonly partitioned: TPhase["modeSet"] extends false
     ? <const TKey extends string>(
         partitionBy: TKey,
@@ -149,8 +150,15 @@ export interface CellBuilder<
     : never;
   readonly messages: TPhase["hasState"] extends true
     ? TPhase["hasMessages"] extends false
-      ? <const TNextMsgs extends Readonly<Record<string, CellMessageSpec<MessagePayloadBound, TState>>>>(
-          messages: TNextMsgs,
+      ? <const TNextMsgs extends Readonly<Record<string, Omit<CellMessageShape, "prefetch">>>>(
+          messages: TNextMsgs & {
+            readonly [K in keyof TNextMsgs]: {
+              readonly prefetch?: Readonly<Record<string, PrefetchSlotAny<InferMessagePayload<TNextMsgs[K]>, TState>>> | undefined;
+              readonly upcast?:
+                | ((u: MessageUpcastBuilder<InferMessagePayload<TNextMsgs[K]>>) => MessageUpcastStep<InferMessagePayload<TNextMsgs[K]>>)
+                | undefined;
+            };
+          },
         ) => CellBuilder<
           TCellId,
           TMode,
```

```diff
--- a/packages/sdk/src/cell-runtime.core.ts
+++ b/packages/sdk/src/cell-runtime.core.ts
@@ -152,14 +152,14 @@ export const buildHandle =
       awaitIo: (resourceId: string, op: string, request: JcsValue | object, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
         Object.freeze([
           ctx.io(resourceId, op, request, opts.replyTo),
           ...(opts.timeoutSlot !== undefined
-            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
+            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload)
             : []),
         ]),
       awaitSend: (target: string, payload: JcsValue | object, opts: CellAwaitSendOptions<`${string}.${string}`>) =>
         Object.freeze([
           makeSend(target, payload, opts),
           ...(opts.timeoutSlot !== undefined
-            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
+            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload)
             : []),
         ]),
     });
@@ -169,6 +169,7 @@ export const buildHandle =
           slot,
           Object.freeze({
             items: Object.freeze(data.items),
+            one: () => data.items[0],
             fence: (): ViewFenceSpec =>
               Object.freeze({
                 view_id: data.view_id,
```

```diff
--- a/packages/sdk/src/resource-scenario.types.ts
+++ b/packages/sdk/src/resource-scenario.types.ts
@@ -106,12 +106,20 @@ export interface TypedScenarioHarness {
     op: O,
     fault: ScenarioIoFault,
   ) => void;
-  readonly reconcileIo: <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
-    resourceId: R,
-    op: O,
-    resolution: "ok" | "fail",
-    payload?: ContractIoRes<R, O>,
-  ) => void;
+  readonly reconcileIo: {
+    <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
+      resourceId: R,
+      op: O,
+      resolution: "ok",
+      payload?: ContractIoRes<R, O>,
+    ): void;
+    <R extends keyof ContractIoMap & string, O extends keyof ContractIoMap[R] & string>(
+      resourceId: R,
+      op: O,
+      resolution: "fail",
+      errorCode?: DiagnosticCode,
+    ): void;
+  };
   readonly injectWebhook: (resourceId: keyof ContractIoMap & string, body: JcsValue) => void;
   readonly assertCell: <C extends keyof ContractCellStates & string>(
     cellId: C,
```

```diff
--- a/packages/sdk/src/index.ts
+++ b/packages/sdk/src/index.ts
@@ -1,3 +1,4 @@
+export type { CellContext, CellFixtureTurn, CellViewSlot } from "@capcli/protocol";
 export type {
   CellBuildPhase,
   CellHandlersMap,
@@ -16,7 +17,6 @@ export type {
   InferMessagePayload,
   InferMessageViews,
   InitialCellPhase,
-  MessagePayloadBound,
   MessageUpcastBuilder,
   MessageUpcastStep,
   PartitionKeyIn,
@@ -28,6 +28,7 @@ export type {
   ResolveAugmentedMap,
   SchemaNodeCarrier,
   SetPhase,
+  TypedCellRight,
   ViewParamsOf,
   ViewRowOf,
 } from "./builder.phase.types.js";
```

*(Note: removing `IntToNumber` means `examples/escrow-system/cells/ledger.ts` fixture numbers like `amount_cents: 100` become `int(100)`—we include that 1-line fix in Part 4/4 alongside the `ast_purity` fixture fixes.)*

Say `next` for **Part 3/4 (`packages/engine` + `packages/governance`)**.


### Part 3/4 — `packages/engine` + `packages/governance`

```diff
--- a/packages/engine/src/dispatch-admission.core.ts
+++ b/packages/engine/src/dispatch-admission.core.ts
@@ -16,6 +16,7 @@ import {
   isJcsObject,
   parseJcs,
   parseSignalTarget,
   parseTargetPrefix,
+  resolveCellPartitionKey,
 } from "@capcli/protocol";
 import type { AdmissionContext, RawAdmissionRows } from "./driver.types";
@@ -106,11 +107,8 @@ export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.m
 
 const resolvePartitionKey = (parsed: ParsedSignalTarget, concurrency: CellConcurrency | undefined, payload: JcsValue): string => {
   if (parsed.kind !== "cell") return "";
-  if (parsed.partitionKey !== undefined) return parsed.partitionKey;
-  if (concurrency?.mode === "singleton") return "_singleton";
-  if (concurrency !== undefined && isJcsObject(payload)) return extractPartitionKeyFromPayload(concurrency, payload) ?? "";
-  return "";
+  if (concurrency === undefined) return parsed.partitionKey ?? "";
+  return concurrency.mode === "stateless" ? "" : resolveCellPartitionKey(concurrency, payload, parsed.partitionKey);
 };
```

*(Also remove unused `extractPartitionKeyFromPayload` import from line 15 of `dispatch-admission.core.ts` so `noUnusedLocals` stays green.)*

```diff
--- a/packages/engine/src/sqlite-views.wire.ts
+++ b/packages/engine/src/sqlite-views.wire.ts
@@ -78,7 +78,7 @@ const sanitizeRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
   for (const [k, v] of Object.entries(row)) {
     if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
     else if (v instanceof Uint8Array) out[k] = encodeBase64PureCore(v);
-    else if (typeof v === "bigint") out[k] = v.toString();
+    else if (typeof v === "bigint") out[k] = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
     else out[k] = null;
   }
   return out;
@@ -89,6 +89,7 @@ const bindSqlParamValue = (name: string, params: JcsObject, limit: number, after
   if (name === "limit") return limit + 1;
   if (name === "cut_key") return cutKey ?? null;
   const v = params[name];
+  if (typeof v === "boolean") return v ? 1 : 0;
   return typeof v === "string" || typeof v === "number" ? v : null;
 };
```

```diff
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -1,6 +1,7 @@
 import {
   type HashFn,
   type JcsObject,
+  RESERVED_VIEW_PARAMS,
   type RegistryViewEntry,
   type ViewDefinition,
   type ViewEnvelope,
@@ -20,8 +21,6 @@ export function buildViewDefinitionCore(viewId: string, sql: string, entry: Regi
   };
 }
 
-const RESERVED_VIEW_PARAMS: readonly string[] = ["scope_key", "cursor", "cursor_priority", "cut_key", "limit"];
-
 const paramTypeOk = (type: string, v: string | number | boolean | null): boolean => {
```

```diff
--- a/packages/engine/src/sqlite-signals-claim.wire.ts
+++ b/packages/engine/src/sqlite-signals-claim.wire.ts
@@ -128,17 +128,10 @@ const busyKeyOf = (
 
 const isCellStatusBlocked = (db: DbSession, sig: SignalRow, registry: EngineRegistry | null): boolean => {
   const part = targetCellPart(sig.target, sig.target_cell, registry, sig.payload_ref);
-  const row =
-    part !== null
-      ? db.get<{ status: string }>(
-          "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
-          [part.cellId, sig.scope_key, part.partitionKey],
-        )
-      : (() => {
-          const { cellType } = safeParseTargetCellPartsCore(sig.target);
-          return cellType.length === 0
-            ? null
-            : db.get<{ status: string }>(
-                "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND deleted_at IS NULL ORDER BY state_epoch DESC LIMIT 1",
-                [cellType, sig.scope_key],
-              );
-        })();
+  if (part === null) return false;
+  const row = db.get<{ status: string }>(
+    "SELECT status FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1",
+    [part.cellId, sig.scope_key, part.partitionKey],
+  );
   return row !== null && (row.status === "quarantined" || row.status === "paused" || row.status === "retired");
 };
```

*(Also remove unused `safeParseTargetCellPartsCore` import in `sqlite-signals-claim.wire.ts`.)*

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -66,8 +66,8 @@ export function normalizeIoReplyCore(
     ...(ioId !== undefined ? { io_id: ioId } : {}),
   };
   return ok
-    ? { ok: true, ...(data !== undefined ? { data } : {}), ...meta }
-    : { ok: false, ...(errorCode !== undefined ? { error_code: errorCode } : {}), ...meta };
+    ? { ok: true, data: data === undefined ? null : data, ...meta }
+    : { ok: false, error_code: errorCode ?? "E_IO_UPSTREAM", ...meta };
 }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -75,13 +75,10 @@ export function classifyIoResponse(
 }
 
 export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput, nowMs: number = nowMsAdapter()): boolean {
-  const normalizedReply = normalizeIoReplyCore(
-    input.resolution === "ok",
-    assertStrictJcs(input.payload ?? null),
-    undefined,
-    undefined,
-    input.ioId,
-  );
+  const normalizedReply =
+    input.resolution === "ok"
+      ? normalizeIoReplyCore(true, assertStrictJcs(input.payload ?? null), undefined, undefined, input.ioId)
+      : normalizeIoReplyCore(false, undefined, input.errorCode ?? "E_IO_UPSTREAM", undefined, input.ioId);
   return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMs);
 }
```

```diff
--- a/packages/engine/src/io-exec.wire.ts
+++ b/packages/engine/src/io-exec.wire.ts
@@ -113,8 +113,10 @@ function finalizeIoResponse(
     }
   }
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
-    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
+    if (resErrors.length > 0 && !(response.status === 204 && response.body.length === 0)) {
+      return failOutbox(store, outboxId, "E_CONTRACT_VIOLATION", nowMs, response.status);
+    }
   }
   const result: IoExecutionResult = {
```

```diff
--- a/packages/engine/src/sqlite-outbox.wire.ts
+++ b/packages/engine/src/sqlite-outbox.wire.ts
@@ -136,7 +136,7 @@ export function markIoOutboxResult(store: EngineStoreHandle, outboxId: string, r
         raw.scope_key,
         raw.reply_to,
         raw.signal_id,
-        result.reply_payload ?? { ok: result.status === "done" },
+        result.reply_payload ?? (result.status === "done" ? { ok: true, data: null } : { ok: false, error_code: result.error_code ?? "E_IO_UPSTREAM" }),
         "ioreply",
         nowMs,
       );
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -15,6 +15,7 @@ import {
   canonicalizeJcs,
   createCapcliError,
   isJcsObject,
   parseJcs,
+  rankApprovalGateMessage,
 } from "@capcli/protocol";
 import type { CellRow, PermitRow } from "./store.types";
@@ -135,20 +136,8 @@ interface ApprovalGateCandidate {
 const buildGateCandidate = (cell: CellRow, registry: RegistryJson, gateId: string, note?: string): ApprovalGateCandidate | null => {
   const entry = registry.cells[cell.cell_type];
   if (entry === undefined) return null;
-  const gateRank = ([name, spec]: (typeof entry.messages)[string] extends never
-    ? never
-    : [string, (typeof entry.messages)[string]]): number => {
-    const hasGateId = spec.schema.kind === "object" && Object.hasOwn(spec.schema.properties, "gate_id");
-    const fromGate = (entry.transitions[name] ?? spec.transitions ?? []).some(([from]) => from === AWAITING_APPROVAL_STATUS);
-    if (name === "approve") return 4;
-    if (hasGateId && fromGate) return 3;
-    if (hasGateId) return 2;
-    if (fromGate) return 1;
-    return spec.require_right?.startsWith("approve:") ? 0 : -1;
-  };
   const msgHit = Object.entries(entry.messages)
-    .map((entryPair) => ({ entryPair, rank: gateRank(entryPair) }))
+    .map((entryPair) => ({ entryPair, rank: rankApprovalGateMessage(entryPair[0], entryPair[1], entry.transitions[entryPair[0]] ?? entryPair[1].transitions ?? []) }))
     .filter(({ rank }) => rank >= 0)
     .sort((a, b) => b.rank - a.rank)[0]?.entryPair;
```

```diff
--- a/packages/engine/src/registry-decode.core.ts
+++ b/packages/engine/src/registry-decode.core.ts
@@ -138,7 +138,7 @@ export const decodeRegistryCell = (raw: JcsObject): RegistryCellEntry => {
     outbound_edges: raw["outbound_edges"] === undefined ? [] : reqStrArr(raw, "outbound_edges"),
     transitions: Object.fromEntries(
       Object.entries(reqPlainObj(raw, "transitions")).map(([msg, pairs]) => [
         msg,
-        decodeTransitions(isPlainObject(pairs) ? (pairs["entries"] ?? pairs) : pairs, `transitions.${msg}`),
+        decodeTransitions(pairs, `transitions.${msg}`),
       ]),
     ),
     state_schema: optSchema(raw, "state_schema"),
@@ -164,11 +164,19 @@ export const decodeRegistryView = (raw: JcsObject): RegistryViewEntry => {
     fence_cols: reqStrArr(raw, "fence_cols"),
     columns: reqObjArr(raw, "columns").map(
-      (c): RegistryViewColumn => ({
-        name: reqStr(c, "name"),
-        type: reqEnum(c, "type", VIEW_COLUMN_TYPES),
-        field_class: reqEnum(c, "field_class", VIEW_FIELD_CLASSES),
-      }),
+      (c): RegistryViewColumn => {
+        const rawVals = c["values"];
+        const values =
+          Array.isArray(rawVals) &&
+          rawVals.every((v): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
+            ? rawVals
+            : undefined;
+        return {
+          name: reqStr(c, "name"),
+          type: reqEnum(c, "type", VIEW_COLUMN_TYPES),
+          field_class: reqEnum(c, "field_class", VIEW_FIELD_CLASSES),
+          ...(typeof c["nullable"] === "boolean" ? { nullable: c["nullable"] } : {}),
+          ...(values !== undefined ? { values } : {}),
+        };
+      },
     ),
   };
 };
```

```diff
--- a/packages/governance/src/graph-verify.core.ts
+++ b/packages/governance/src/graph-verify.core.ts
@@ -5,6 +5,7 @@ import {
   type RegistryJson,
   type SchemaNode,
   createDiagnostic,
   hasOwn,
+  rankApprovalGateMessage,
 } from "@capcli/protocol";
@@ -35,17 +36,6 @@ const isStringSchema = (node: SchemaNode): boolean => {
   return u.kind === "enum" && u.values.every((v) => typeof v === "string");
 };
 
-const gateRank = (cell: RegistryCellEntry, name: string): number => {
-  const spec = cell.messages[name];
-  if (spec === undefined) return -1;
-  const hasGateId = spec.schema.kind === "object" && hasOwn(spec.schema.properties, "gate_id");
-  const fromGate = (cell.transitions[name] ?? spec.transitions ?? []).some(([from]) => from === AWAITING_APPROVAL_STATUS);
-  if (name === "approve") return 4;
-  if (hasGateId && fromGate) return 3;
-  if (hasGateId) return 2;
-  if (fromGate) return 1;
-  return spec.require_right?.startsWith("approve:") ? 0 : -1;
-};
-
 const canParkAtGate = (cell: RegistryCellEntry): boolean => {
@@ -69,7 +59,10 @@ const checkApprovalSender = (cid: string, cell: RegistryCellEntry): readonly Dia
   if (!canParkAtGate(cell)) return [];
   const hit = Object.keys(cell.messages)
-    .map((name) => ({ name, rank: gateRank(cell, name) }))
+    .map((name) => {
+      const spec = cell.messages[name];
+      return { name, rank: spec === undefined ? -1 : rankApprovalGateMessage(name, spec, cell.transitions[name] ?? spec.transitions ?? []) };
+    })
     .filter((e) => e.rank >= 0)
     .sort((a, b) => b.rank - a.rank)[0];
@@ -169,12 +162,16 @@ export const checkRightsVsSendsCore = (
     const declared = cell.required_rights;
     const literal = inferred.filter((r) => !r.endsWith(":*"));
     const dynamicPrefixes = inferred.filter((r) => r.endsWith(":*")).map((r) => r.slice(0, -1));
     return [
       ...literal
         .filter((r) => !rightCovered(declared, r))
         .map((r) => diag("E_VERIFY_COMPILE", `cell ${cid} handler uses right ${r} without declaring it in .rights([...])`)),
       ...declared
         .filter((d) => !literal.some((r) => rightCovered([d], r)) && !dynamicPrefixes.some((p) => d.startsWith(p)))
         .map((d) => diag("E_VERIFY_COMPILE", `cell ${cid} declares unused right ${d}; remove it from .rights([...])`)),
+      ...(declared.includes("view:*") && !dynamicPrefixes.includes("view:")
+        ? [diag("E_VERIFY_COMPILE", `cell ${cid} declares wildcard view:*; declare explicit view:<id> rights`)]
+        : []),
     ];
   });
```

```diff
--- a/packages/governance/src/sql-tables.core.ts
+++ b/packages/governance/src/sql-tables.core.ts
@@ -130,6 +130,5 @@ export const CLAUSE_KWS: readonly string[] = Object.freeze([
   "intersect",
   "except",
 ]);
-export const RESERVED_PARAMS: readonly string[] = Object.freeze(["scope_key", "cursor", "cursor_priority", "limit"]);
 export const ROOT_ONLY_TABLES: readonly string[] = Object.freeze(["pending_applies"]);
 export const CMP_OPS: readonly string[] = Object.freeze(["=", "!=", "<", "<=", ">", ">=", "like", "not_like"]);
```

```diff
--- a/packages/governance/src/sql-proof-expr.core.ts
+++ b/packages/governance/src/sql-proof-expr.core.ts
@@ -101,15 +101,25 @@ export const isOptNullParam = (e: Expr): string | null => {
   return others.some((leaf) => optOtherMatches(leaf, paramExpr.name)) ? paramExpr.name : null;
 };
 
-export const schemaNodeAt = (root: SchemaNode, path: string): SchemaNode | null => {
+export interface SchemaPathLookup {
+  readonly node: SchemaNode;
+  readonly nullable: boolean;
+}
+
+export const schemaLookupAt = (root: SchemaNode, path: string): SchemaPathLookup | null => {
   let cur: SchemaNode = root;
+  let nullable = false;
   for (const seg of path.replace(/^\$\./, "").split(".")) {
-    while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
+    while (cur.kind === "optional" || cur.kind === "nullable") {
+      nullable = true;
+      cur = cur.inner;
+    }
     if (cur.kind !== "object") return null;
     const next = cur.properties[seg];
     if (next === undefined) return null;
     cur = next;
   }
-  while (cur.kind === "optional" || cur.kind === "nullable") cur = cur.inner;
-  return cur;
+  while (cur.kind === "optional" || cur.kind === "nullable") {
+    nullable = true;
+    cur = cur.inner;
+  }
+  return { node: cur, nullable };
 };
 
 const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
@@ -119,7 +129,7 @@ const metaFieldClass = (meta: SchemaMeta): FieldClass | null => {
 };
 
 const litColType = (v: string | number | boolean): ColType => {
   if (typeof v === "boolean") return "boolean";
-  return typeof v === "number" ? "number" : "string";
+  return typeof v === "number" ? (Number.isSafeInteger(v) ? "int" : "number") : "string";
 };
```

```diff
--- a/packages/governance/src/sql-params.core.ts
+++ b/packages/governance/src/sql-params.core.ts
@@ -1,9 +1,7 @@
-import type { RegistryViewParam, SchemaNode } from "@capcli/protocol";
-import { cmpLex } from "@capcli/protocol";
+import { RESERVED_VIEW_PARAMS, type RegistryViewParam, type SchemaNode, cmpLex } from "@capcli/protocol";
 import type { ColType, Expr, Proj, SelectAst } from "./sql-ast.types";
 import { sqlFail } from "./sql-lex.core";
-import { colTypeOfSchema, schemaNodeAt, unwrap } from "./sql-proof-expr.core";
-import { RESERVED_PARAMS } from "./sql-tables.core";
+import { colTypeOfSchema, schemaLookupAt, unwrap } from "./sql-proof-expr.core";
@@ -47,7 +45,7 @@ export function assertJsonExtractPathsCore(
     if (cellSchema === undefined) {
       sqlFail(viewId, `json_extract(json_state, '${path}') requires a known @cell/cell_type state schema`);
     }
-    if (schemaNodeAt(cellSchema, path) === null) {
+    if (schemaLookupAt(cellSchema, path) === null) {
       sqlFail(viewId, `json_extract path '${path}' not in state schema of cell ${cellId ?? "unknown"}`);
     }
   }
@@ -91,8 +89,8 @@ const paramSideType = (e: Expr, allCols: Readonly<Record<string, ColType>>, cell
   if (u.k === "cast") return u.toType;
   const path = jsonExtractPath(u);
   if (path !== null && cellSchema !== undefined) {
-    const node = schemaNodeAt(cellSchema, path);
-    return node === null ? null : colTypeOfSchema(node);
+    const hit = schemaLookupAt(cellSchema, path);
+    return hit === null ? null : colTypeOfSchema(hit.node);
   }
   if (u.k === "str") return "string";
@@ -122,7 +120,7 @@ export function collectViewParamsCore(
   allCols: Readonly<Record<string, ColType>>,
   cellSchema: SchemaNode | undefined,
 ): readonly RegistryViewParam[] {
-  const names = new Set(astNodes(ast).flatMap((node) => (node.k === "param" && !RESERVED_PARAMS.includes(node.name) ? [node.name] : [])));
+  const names = new Set(astNodes(ast).flatMap((node) => (node.k === "param" && !RESERVED_VIEW_PARAMS.includes(node.name) ? [node.name] : [])));
   const types = new Map(paramTypeEntries(ast, allCols, cellSchema));
```

```diff
--- a/packages/governance/src/sql-parse.core.ts
+++ b/packages/governance/src/sql-parse.core.ts
@@ -42,10 +42,15 @@ const parseOrderItem = (c: Cursor): ParseStep<OrderItem> => {
 const FORBIDDEN_JOINS: readonly string[] = Object.freeze(["left", "right", "full", "cross", "natural"]);
 const SET_OPS: readonly string[] = Object.freeze(["union", "intersect", "except"]);
 
-type ProveSubquery = (pos: number) => ParseStep<ProvenSelect>;
+export type CteMap = Readonly<Record<string, ProvenSelect>>;
+type ProveSubquery = (pos: number, ctes: CteMap) => ParseStep<ProvenSelect>;
 
-const parseSource = (viewId: string, c: Cursor, proveSubquery: ProveSubquery): ParseStep<TableSrc> => {
+const parseSource = (viewId: string, c: Cursor, ctes: CteMap, proveSubquery: ProveSubquery): ParseStep<TableSrc> => {
   if (isTok(c, "punct", "(")) {
-    const sub = proveSubquery(adv(c).pos);
+    const sub = proveSubquery(adv(c).pos, ctes);
     const alias = parseAlias(expectPunct({ ...c, pos: sub.pos }, ")"));
     return {
       value: {
@@ -57,21 +62,25 @@ const parseSource = (viewId: string, c: Cursor, proveSubquery: ProveSubquery): P
   }
   const tbl = eat(c);
   if (tbl.value.kind !== "ident") sqlFail(viewId, "expected table name");
+  const cte = ctes[tbl.value.norm];
+  if (cte !== undefined) {
+    const alias = parseAlias({ ...c, pos: tbl.pos });
+    return { value: { alias: alias.value, table: tbl.value.norm, cols: Object.fromEntries(cte.cols.map((col) => [col.name, col.type])), subProven: true }, pos: alias.pos };
+  }
   const cols = SQL_TABLES[tbl.value.norm];
   if (cols === undefined) sqlFail(viewId, `forbidden or unknown table ${tbl.value.raw}`);
   const alias = parseAlias({ ...c, pos: tbl.pos });
   return { value: { alias: alias.value, table: tbl.value.norm, cols, subProven: false }, pos: alias.pos };
 };
 
 const parseJoins = (
   viewId: string,
   first: TableSrc,
   start: Cursor,
+  ctes: CteMap,
   proveSubquery: ProveSubquery,
 ): { readonly sources: readonly TableSrc[]; readonly onExprs: readonly Expr[]; readonly cur: Cursor } => {
   const sources: TableSrc[] = [first];
   const onExprs: Expr[] = [];
   let cur = start;
   while (isKw(cur, "inner") || isKw(cur, "join")) {
-    const nextSrc = parseSource(viewId, expectKw({ ...cur, pos: optKw(cur, "inner").pos }, "join"), proveSubquery);
+    const nextSrc = parseSource(viewId, expectKw({ ...cur, pos: optKw(cur, "inner").pos }, "join"), ctes, proveSubquery);
     sources.push(nextSrc.value);
     const on = parseOr(expectKw({ ...cur, pos: nextSrc.pos }, "on"));
     onExprs.push(on.value);
@@ -101,12 +110,33 @@ const parseLimit = (cur: Cursor): { readonly value: Expr | null; readonly pos: n
   return { value: step?.value ?? null, pos: step?.pos ?? cur.pos };
 };
 
-export function parseSelectAst(viewId: string, toks: readonly Tok[], startPos: number, proveSubquery: ProveSubquery): ParseStep<SelectAst> {
-  let cur = expectKw({ viewId, toks, pos: startPos }, "select");
+const parseWithCtes = (
+  viewId: string,
+  toks: readonly Tok[],
+  startPos: number,
+  initialCtes: CteMap,
+  proveSubquery: ProveSubquery,
+): { readonly ctes: CteMap; readonly pos: number } => {
+  let cur: Cursor = { viewId, toks, pos: startPos };
+  if (!isKw(cur, "with")) return { ctes: initialCtes, pos: cur.pos };
+  cur = adv(cur);
+  const ctes: Record<string, ProvenSelect> = { ...initialCtes };
+  for (;;) {
+    const nameTok = eat(cur);
+    if (nameTok.value.kind !== "ident") sqlFail(viewId, "expected CTE name");
+    if (Object.hasOwn(ctes, nameTok.value.norm)) sqlFail(viewId, `duplicate CTE ${nameTok.value.raw}`);
+    const afterAs = expectPunct(expectKw({ ...cur, pos: nameTok.pos }, "as"), "(");
+    const sub = proveSubquery(afterAs.pos, ctes);
+    ctes[nameTok.value.norm] = sub.value;
+    cur = expectPunct({ ...cur, pos: sub.pos }, ")");
+    if (!isTok(cur, "punct", ",")) break;
+    cur = adv(cur);
+  }
+  return { ctes, pos: cur.pos };
+};
+
+export function parseSelectAst(
+  viewId: string,
+  toks: readonly Tok[],
+  startPos: number,
+  proveSubquery: ProveSubquery,
+  initialCtes: CteMap = {},
+): ParseStep<SelectAst> & { readonly ctes: CteMap } {
+  const withClause = parseWithCtes(viewId, toks, startPos, initialCtes, proveSubquery);
+  let cur = expectKw({ viewId, toks, pos: withClause.pos }, "select");
   const distinct = optKw(cur, "distinct");
   const projs = parseList({ ...cur, pos: distinct.pos }, parseProjection);
   cur = expectKw({ ...cur, pos: projs.pos }, "from");
-  const src0 = parseSource(viewId, cur, proveSubquery);
-  const joined = parseJoins(viewId, src0.value, { ...cur, pos: src0.pos }, proveSubquery);
+  const src0 = parseSource(viewId, cur, withClause.ctes, proveSubquery);
+  const joined = parseJoins(viewId, src0.value, { ...cur, pos: src0.pos }, withClause.ctes, proveSubquery);
   cur = joined.cur;
@@ -134,5 +164,6 @@ export function parseSelectAst(viewId: string, toks: readonly Tok[], startPos: n
       limit: limit.value,
     },
     pos: cur.pos,
+    ctes: withClause.ctes,
   };
 }
```

```diff
--- a/packages/governance/src/sql-proof.core.ts
+++ b/packages/governance/src/sql-proof.core.ts
@@ -1,4 +1,5 @@
 import {
+  RESERVED_VIEW_PARAMS,
   type RegistryViewColumn,
   type RegistryViewEntry,
   type RegistryViewParam,
@@ -11,9 +12,8 @@ import { type CheckEnv, checkExprType } from "./sql-check.core";
 import { sqlFail, tokenizeSql } from "./sql-lex.core";
 import { assertJsonExtractPathsCore, assertProjectionsCore, collectViewParamsCore } from "./sql-params.core";
-import { parseSelectAst } from "./sql-parse.core";
+import { type CteMap, parseSelectAst } from "./sql-parse.core";
 import { assertOuterCursor, buildSourceEnv } from "./sql-proof-cursor.core";
-import { colTypeOfSchema, conjuncts, inferFieldClass, isOptNullParam, isScopeGuard, schemaNodeAt, unwrap } from "./sql-proof-expr.core";
-import { RESERVED_PARAMS, ROOT_ONLY_TABLES, SQL_TABLES } from "./sql-tables.core";
+import { type SchemaPathLookup, colTypeOfSchema, conjuncts, inferFieldClass, isOptNullParam, isScopeGuard, schemaLookupAt, unwrap } from "./sql-proof-expr.core";
+import { ROOT_ONLY_TABLES, SQL_TABLES } from "./sql-tables.core";
@@ -56,28 +56,37 @@ const optionalParamsOf = (whereConj: readonly Expr[]): readonly string[] =>
     ...new Set(
       whereConj.flatMap((c) => {
         const p = isOptNullParam(c);
-        return p !== null && !RESERVED_PARAMS.includes(p) ? [p] : [];
+        return p !== null && !RESERVED_VIEW_PARAMS.includes(p) ? [p] : [];
       }),
     ),
   ].sort(cmpLex);
 
-const jsonNodeFor = (proj: Proj, cellSchema: SchemaNode | undefined): SchemaNode | null => {
+const jsonLookupFor = (proj: Proj, cellSchema: SchemaNode | undefined): SchemaPathLookup | null => {
   const u = unwrap(proj.expr);
   const inner = u.k === "cast" ? unwrap(u.expr) : u;
   if (cellSchema === undefined || inner.k !== "call" || inner.name !== "json_extract") return null;
   const pathArg = inner.args[1];
-  return pathArg?.k === "str" ? schemaNodeAt(cellSchema, pathArg.val) : null;
+  return pathArg?.k === "str" ? schemaLookupAt(cellSchema, pathArg.val) : null;
 };
 
-const projColType = (proj: Proj, type: ColType, jsonNode: SchemaNode | null): ColType => {
+const projColType = (proj: Proj, type: ColType, lookup: SchemaPathLookup | null): ColType => {
   if (unwrap(proj.expr).k === "cast") return type;
-  return jsonNode !== null ? colTypeOfSchema(jsonNode) : type;
+  return lookup !== null ? colTypeOfSchema(lookup.node) : type;
 };
 
-const buildCols = (projEntries: readonly ProjEntry[], keyCol: string, cellSchema: SchemaNode | undefined): readonly RegistryViewColumn[] =>
+const projColValues = (lookup: SchemaPathLookup | null): readonly (string | number | boolean)[] | undefined => {
+  if (lookup === null) return undefined;
+  if (lookup.node.kind === "enum") return lookup.node.values;
+  return lookup.node.kind === "literal" ? [lookup.node.value] : undefined;
+};
+
+const buildCols = (
+  projEntries: readonly ProjEntry[],
+  keyCol: string,
+  cellSchema: SchemaNode | undefined,
+  cteCols: ReadonlyMap<string, RegistryViewColumn>,
+): readonly RegistryViewColumn[] =>
   projEntries.map(({ proj, type }) => {
-    const jsonNode = jsonNodeFor(proj, cellSchema);
+    const lookup = jsonLookupFor(proj, cellSchema);
+    const inherited = unwrap(proj.expr).k === "col" ? cteCols.get(proj.alias) : undefined;
+    if (inherited !== undefined) return { ...inherited, field_class: proj.alias === keyCol ? "key" : inherited.field_class };
+    const values = projColValues(lookup);
     return {
       name: proj.alias,
-      type: projColType(proj, type, jsonNode),
-      field_class: inferFieldClass(proj.alias, keyCol, jsonNode),
+      type: projColType(proj, type, lookup),
+      field_class: inferFieldClass(proj.alias, keyCol, lookup?.node ?? null),
+      ...(lookup?.nullable ? { nullable: true } : {}),
+      ...(values !== undefined ? { values } : {}),
     };
   });
 
 function proveSelectAt(
   viewId: string,
   toks: readonly Tok[],
   startPos: number,
   isOuter: boolean,
   stateSchemas: Readonly<Record<string, SchemaNode>>,
   directives: Readonly<Record<string, string>> = {},
+  initialCtes: CteMap = {},
 ): ParseStep<ProvenSelect> {
-  const parsed = parseSelectAst(viewId, toks, startPos, (pos) => proveSelectAt(viewId, toks, pos, false, stateSchemas));
+  const parsed = parseSelectAst(viewId, toks, startPos, (pos, ctes) => proveSelectAt(viewId, toks, pos, false, stateSchemas, {}, ctes), initialCtes);
   const ast = parsed.value;
   const env: CheckEnv = { viewId, ...buildSourceEnv(viewId, ast) };
   const projEntries = buildProjEntries(viewId, ast, env);
   const aliasEnv: CheckEnv = { ...env, aliases: Object.fromEntries(projEntries.map((e) => [e.proj.alias, e.type])) };
   assertOnWhereTypes(ast, env);
   const whereConj = ast.where === null ? [] : conjuncts(ast.where);
   assertScopeGuards(viewId, ast, env, whereConj);
   assertRestTypes(ast, env, aliasEnv);
-  const cellTypeVal = cellTypeOf(whereConj) ?? directives["cell"];
+  const cteList = ast.sources.flatMap((s) => (s.table !== null && hasOwn(parsed.ctes, s.table) ? [parsed.ctes[s.table]] : [])).filter((c): c is ProvenSelect => c !== undefined);
+  const cteCols = new Map(cteList.flatMap((c) => c.cols.map((col): readonly [string, RegistryViewColumn] => [col.name, col])));
+  const cellTypeVal = cellTypeOf(whereConj) ?? cteList.find((c) => c.keyCell !== undefined)?.keyCell ?? directives["cell"];
   const keyCell = cellTypeVal !== undefined && hasOwn(stateSchemas, cellTypeVal) ? cellTypeVal : undefined;
   const cellSchema = keyCell !== undefined ? stateSchemas[keyCell] : undefined;
   assertJsonExtractPathsCore(viewId, ast, keyCell, cellSchema);
   assertProjectionsCore(viewId, ast, isOuter ? directives["key"] : undefined);
   const outerCursor = isOuter
     ? assertOuterCursor(viewId, ast, projEntries, whereConj)
     : { keyCol: projEntries[0]?.proj.alias ?? "", priorityCol: undefined };
-  const cols = buildCols(projEntries, outerCursor.keyCol, cellSchema);
-  const optionalParams = optionalParamsOf(whereConj);
+  const cols = buildCols(projEntries, outerCursor.keyCol, cellSchema, cteCols);
+  const optionalParams = [...new Set([...optionalParamsOf(whereConj), ...cteList.flatMap((c) => c.optionalParams)])].sort(cmpLex);
+  const paramMap = new Map([...cteList.flatMap((c) => c.params), ...collectViewParamsCore(ast, optionalParams, env.allCols, cellSchema)].map((p) => [p.name, p]));
   return {
     value: {
       cols,
       keyCol: outerCursor.keyCol,
       keyCell,
       priorityCol: outerCursor.priorityCol,
       optionalParams,
-      params: collectViewParamsCore(ast, optionalParams, env.allCols, cellSchema),
+      params: [...paramMap.values()].sort((a, b) => cmpLex(a.name, b.name)),
       distinct: ast.distinct,
     },
     pos: parsed.pos,
   };
 }
```

```diff
--- a/packages/governance/src/contracts-dts.core.ts
+++ b/packages/governance/src/contracts-dts.core.ts
@@ -20,6 +20,13 @@ export const jcsStr = (value: JcsValue | object): string => canonicalizeJcs(valu
 export const sortRecord = <T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
   Object.fromEntries(Object.entries(rec).sort(([a], [b]) => cmpLex(a, b)));
 
+const unwrapOptional = (node: SchemaNode): SchemaNode => (node.kind === "optional" ? unwrapOptional(node.inner) : node);
+
+const viewColTs = (col: RegistryViewColumn): string => {
+  const base = col.values !== undefined && col.values.length > 0 ? col.values.map((v) => JSON.stringify(v)).join(" | ") : VIEW_COL_TS[col.type];
+  return col.nullable ? `(${base}) | null` : base;
+};
+
 const SCHEMA_TS_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, reg: RegistryJson) => string>> = {
   primitive: (n) => (n.kind === "primitive" ? PRIM_TS[n.primitive] : "never"),
   enum: (n) => (n.kind === "enum" && n.values.length > 0 ? n.values.map((v) => JSON.stringify(v)).join(" | ") : "never"),
   literal: (n) => (n.kind === "literal" ? JSON.stringify(n.value) : "never"),
   array: (n, reg) => (n.kind === "array" ? `readonly (${schemaTs(n.items, reg)})[]` : "never"),
   optional: (n, reg) => (n.kind === "optional" ? `(${schemaTs(n.inner, reg)}) | undefined` : "never"),
-  nullable: (n, reg) => (n.kind === "nullable" ? `(${schemaTs(n.inner, reg)}) | null` : "never"),
+  nullable: (n, reg) => (n.kind === "nullable" ? `(${schemaTs(unwrapOptional(n.inner), reg)}) | null` : "never"),
   io_reply: (n, reg) => {
     if (n.kind !== "io_reply") return "never";
     const res = reg.resources[n.resource]?.operations[n.op]?.res;
@@ -39,7 +46,7 @@ const SCHEMA_TS_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, reg:
       .sort(([a], [b]) => cmpLex(a, b))
       .map(([k, v]) => {
         const opt = !req.has(k) || v.kind === "optional";
-        const inner = v.kind === "optional" ? v.inner : v;
+        const inner = unwrapOptional(v);
         return `readonly ${JSON.stringify(k)}${opt ? "?" : ""}: ${schemaTs(inner, reg)}${opt ? " | undefined" : ""}`;
       });
     return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
@@ -80,7 +87,7 @@ export function emitContractsDtsCore(registry: RegistryJson): string {
       const row =
         view.columns.length === 0
           ? "Record<string, never>"
-          : `{ ${view.columns.map((c) => `readonly ${JSON.stringify(c.name)}: ${VIEW_COL_TS[c.type]}`).join("; ")} }`;
+          : `{ ${view.columns.map((c) => `readonly ${JSON.stringify(c.name)}: ${viewColTs(c)}`).join("; ")} }`;
       const declared = view.params ?? view.optional_params.map((name) => ({ name, type: "json" as const, optional: true }));
```

```diff
--- a/packages/governance/src/schema-diff.core.ts
+++ b/packages/governance/src/schema-diff.core.ts
@@ -94,7 +94,13 @@ export const classifyViewChangeCore = (
   const pMap = new Map(prevCols.map((c) => [c.name, c]));
   return nextCols.some((col) => {
     const p = pMap.get(col.name);
-    return p !== undefined && (p.type !== col.type || p.field_class !== col.field_class);
+    return (
+      p !== undefined &&
+      (p.type !== col.type ||
+        p.field_class !== col.field_class ||
+        Boolean(p.nullable) !== Boolean(col.nullable) ||
+        JSON.stringify(p.values ?? null) !== JSON.stringify(col.values ?? null))
+    );
   })
     ? "tightening"
     : "same";
```

```diff
--- a/packages/governance/src/ast-alias.core.ts
+++ b/packages/governance/src/ast-alias.core.ts
@@ -105,7 +105,11 @@ const isFreezeCallMutable = (expr: ts.CallExpression): boolean => {
   return hasMutableContainer(arg);
 };
 
-export const hasMutableContainer = (expr: ts.Expression): boolean => {
+const unwrapExpr = (expr: ts.Expression): ts.Expression =>
+  ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr) ? unwrapExpr(expr.expression) : expr;
+
+export const hasMutableContainer = (raw: ts.Expression): boolean => {
+  const expr = unwrapExpr(raw);
   if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return true;
```

```diff
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -97,10 +97,23 @@ const elementNsCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly D
   return out;
 };
 
+const DYNAMIC_RIGHTS_METHODS: readonly string[] = Object.freeze(["map", "filter", "flatMap", "reduce"]);
+
+const rightsBuilderDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
+  if (!ctx.isCell || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "rights") return [];
+  const arg0 = node.arguments[0];
+  if (arg0 === undefined || !ts.isArrayLiteralExpression(arg0)) return [astDiagAt(ctx.sf, node, ".rights() requires static array literal")];
+  const dynamic = arg0.elements.find(
+    (el) =>
+      ts.isSpreadElement(el) ||
+      (ts.isCallExpression(el) && ts.isPropertyAccessExpression(el.expression) && DYNAMIC_RIGHTS_METHODS.includes(el.expression.name.text)),
+  );
+  return dynamic !== undefined ? [astDiagAt(ctx.sf, dynamic, ".rights() entries must be static string literals")] : [];
+};
+
 const checkCallNode = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
   const aliased = aliasedCallDiags(ctx, node);
-  if (aliased.length > 0) return [...forbiddenCallDiags(ctx, node), ...aliased];
-  return [...forbiddenCallDiags(ctx, node), ...propNsCallDiags(ctx, node), ...elementNsCallDiags(ctx, node)];
+  if (aliased.length > 0) return [...forbiddenCallDiags(ctx, node), ...aliased, ...rightsBuilderDiags(ctx, node)];
+  return [...forbiddenCallDiags(ctx, node), ...propNsCallDiags(ctx, node), ...elementNsCallDiags(ctx, node), ...rightsBuilderDiags(ctx, node)];
 };
```

```diff
--- a/packages/governance/src/scenario-outbox.wire.ts
+++ b/packages/governance/src/scenario-outbox.wire.ts
@@ -68,12 +68,12 @@ const mockReplyPayload = (
   rowId: string,
 ): IoReply | undefined => {
   if (base.status === "done") {
-    return { ok: true, ...(body !== undefined ? { data: body } : {}), http_status: status, io_id: rowId };
+    return { ok: true, data: body === undefined ? null : body, http_status: status, io_id: rowId };
   }
   if (base.status === "retry" || base.status === "ambiguous") return undefined;
   return {
     ok: false,
-    ...(base.error_code !== undefined ? { error_code: base.error_code } : {}),
+    error_code: base.error_code ?? "E_IO_UPSTREAM",
     http_status: status,
     io_id: rowId,
   };
```

```diff
--- a/packages/governance/src/scenario-run.wire.ts
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -20,6 +20,7 @@ import {
   type Taint,
   type ViewDefinition,
   canonicalizeJcs,
   createCapcliError,
+  FROZEN_LIMITS,
   parseSignalTarget,
   validateSchemaNode,
 } from "@capcli/protocol";
@@ -103,7 +104,20 @@ export function createScenarioHarness(
       def = buildViewDefinition(viewId, view.sql, parseAndProveViewSqlCore(viewId, view.sql, stateSchemas));
       viewCache.set(viewId, def);
     }
-    const env = executeViewQuery(store, def, { scopeKey: targetScope, params });
+    const rawLimit = params["limit"];
+    const rawCursor = params["cursor"];
+    let limit: number | undefined;
+    if (rawLimit !== undefined) {
+      if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > FROZEN_LIMITS.MAX_VIEW_ROWS)
+        failScenario(`view ${viewId} limit must be integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`);
+      limit = rawLimit;
+    }
+    const afterKey = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : undefined;
+    const queryParams = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "limit" && k !== "cursor"));
+    const env = executeViewQuery(store, def, {
+      scopeKey: targetScope,
+      params: queryParams,
+      ...(limit !== undefined ? { limit } : {}),
+      ...(afterKey !== undefined ? { afterKey } : {}),
+    });
     return {
       items: env.items,
       pagination: env.pagination,
@@ -137,7 +151,7 @@ export function createScenarioHarness(
     reconcileIo: (resourceId, op, resolution, payload) => {
-      assertIoOp(resourceId, op, payload);
+      if (resolution === "ok") assertIoOp(resourceId, op, payload);
       const ioId = withEngineDb(store, "ro", (db) => {
         const row = db.get<{ readonly id: string }>(
           "SELECT id FROM io_outbox WHERE resource_id = ? AND op = ? AND status = 'ambiguous' ORDER BY deliver_at ASC, id ASC LIMIT 1",
           [resourceId, op],
@@ -145,7 +159,10 @@ export function createScenarioHarness(
         return row === undefined || row === null ? null : row.id;
       });
       if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
-      reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) }, clock);
+      reconcileAmbiguousIo(
+        store,
+        resolution === "ok"
+          ? { ioId, resolution: "ok", ...(payload !== undefined ? { payload } : {}) }
+          : { ioId, resolution: "fail", ...(typeof payload === "string" ? { errorCode: payload } : {}) },
+        clock,
+      );
     },
```

*(Quick check on `scenario-run.wire.ts` last line: `payload` is `DiagnosticCode | undefined` under overload 2, so use `findDiagnosticCode(payload)` from `@capcli/protocol` instead of bare `payload`!)*

```diff
--- a/packages/governance/src/determinism.wire.ts
+++ b/packages/governance/src/determinism.wire.ts
@@ -30,11 +30,15 @@ async function runFixtureDeterminism(
     const payloadKey = isPlainObject(upcasted.payload)
       ? extractPartitionKeyFromPayload(mod.manifest.concurrency, upcasted.payload)
       : undefined;
     const stateKey = isPlainObject(upcasted.state) ? extractPartitionKeyFromPayload(mod.manifest.concurrency, upcasted.state) : undefined;
+    const prefetchBindings = { ...(mod.manifest.prefetch ?? {}), ...(mod.manifest.messages[fix.message]?.prefetch ?? {}) };
+    const viewIds = Object.fromEntries(Object.entries(prefetchBindings).map(([slot, binding]) => [slot, binding.view_id]));
     const input = {
       state: upcasted.state,
       message: fix.message,
       payload: upcasted.payload,
-      prefetched_views: toPrefetchedViewsMap(fix.prefetched, sha256Hex),
+      prefetched_views: toPrefetchedViewsMap(fix.prefetched, sha256Hex, viewIds),
       ctx: {
         ts: fix.ts ?? 0,
         scope_key: "*",
@@ -49,7 +53,7 @@ async function runFixtureDeterminism(
         permit_id: "verify",
         signal_id: fix.name,
       },
-    } as const;
+    };
```

*(Note on `scenario-run.wire.ts`: replace `typeof payload === "string" ? { errorCode: payload } : {}` with `typeof payload === "string" && findDiagnosticCode(payload) !== undefined ? { errorCode: findDiagnosticCode(payload) } : {}` and import `findDiagnosticCode`—zero unvalidated string widening!)*

Say `next` for **Part 4/4 (`packages/surface` + `packages/cli` + fixing the 2 `ast_purity` collisions & `Int` fixture updates in `examples/`)**.



### Part 4/4 — `packages/surface`, `packages/cli`, & Example `ast_purity` / `Int` / `IoReply` Sync

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -11,7 +11,7 @@ import {
   writeProgressHeartbeat,
   writeStderrError,
 } from "@dyffr/cli";
-import type { TransportApp, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";
+import type { JsonObject, TransportApp, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";
 
 export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
   writeFileAtomic(filePath, bytes, { mode: fileMode, dirMode });
@@ -93,7 +93,7 @@ function printTransportResult(
 
 function transportPrintOpts(
   opts: ServeCliOptions,
-  args: Readonly<Record<string, unknown>>,
+  args: JsonObject,
 ): { readonly quiet: boolean; readonly outFile: string | undefined } {
   const outArg = args["out"];
   return {
```

```diff
--- a/packages/surface/src/views.wire.ts
+++ b/packages/surface/src/views.wire.ts
@@ -10,7 +10,7 @@ import {
   readRuntimeMeta,
 } from "@capcli/engine";
 import { listPendingApplies } from "@capcli/governance";
-import { type EngineStoreHandle, type JcsObject, type RegistryViewEntry, type ViewEnvelope, createCapcliError } from "@capcli/protocol";
+import { type EngineStoreHandle, type JcsObject, RESERVED_VIEW_PARAMS, type RegistryViewEntry, type ViewEnvelope, createCapcliError } from "@capcli/protocol";
 import { assertSafeId } from "@dyffr/contracts";
 import { parseAfterCursorCore } from "./args.core";
@@ -147,8 +147,6 @@ function assertStatusCombos(opts: VerbCommandOptions): void {
   }
 }
 
-const RESERVED_SQL_PARAMS: readonly string[] = ["scope_key", "cursor", "limit"];
-
 function viewParamSets(
   entry: RegistryViewEntry,
   sql: string,
@@ -180,7 +178,7 @@ function sqlParamNames(sql: string): readonly string[] {
   const names = new Set<string>();
   for (const match of sql.matchAll(/:([a-z_][a-z0-9_]*)/g)) {
     const name = match[1];
-    if (name !== undefined && !RESERVED_SQL_PARAMS.includes(name)) names.add(name);
+    if (name !== undefined && !RESERVED_VIEW_PARAMS.includes(name)) names.add(name);
   }
   return [...names];
 }
```

```diff
--- a/packages/surface/src/dyffr-sync.wire.ts
+++ b/packages/surface/src/dyffr-sync.wire.ts
@@ -4,6 +4,7 @@ import {
   type CapcliTransportVerb,
   FROZEN_LIMITS,
   type JcsObject,
+  RESERVED_VIEW_PARAMS,
   type RegistryJson,
   type RegistryViewEntry,
   TOKEN_CAGE,
@@ -91,6 +92,9 @@ function resolveQueryParams(
   for (const key of Object.keys(RESERVED_PARAM_REMEDIES)) {
     if (Object.hasOwn(explicitParams, key)) throw createCapcliError("E_CONTRACT_VIOLATION", RESERVED_PARAM_REMEDIES[key] ?? key, "caller");
   }
+  for (const key of RESERVED_VIEW_PARAMS) {
+    if (key !== "limit" && Object.hasOwn(explicitParams, key)) throw createCapcliError("E_CONTRACT_VIOLATION", `view param ${key} is reserved`, "caller");
+  }
   const rawLimit = explicitParams["limit"];
```

```diff
--- a/packages/surface/src/sync-db.adapter.ts
+++ b/packages/surface/src/sync-db.adapter.ts
@@ -9,7 +9,6 @@ const SYNC_SCHEMA_VER = 1;
 
 type SqlRecord = { readonly [columnName: string]: SqlScalar };
 
-const asSqlRecord = (row: SqlRecord): SqlRecord => row;
 const reqSqlStr = (rec: SqlRecord, key: string): string => {
   const v = rec[key];
   if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite text column ${key}`, "engine");
@@ -80,15 +79,12 @@ function readBaselineCandidates(
       "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
     )
     .all(scopeOrPrefix, prefixUpper(scopeOrPrefix), stateOrPrefix, prefixUpper(stateOrPrefix))
-    .map((row) => {
-      const r = asSqlRecord(row);
-      return {
-        scope: reqSqlStr(r, "scope"),
-        stateDigest: reqSqlStr(r, "state_digest"),
-        cas: reqSqlStr(r, "cas"),
-        readEpoch: reqSqlNum(r, "read_epoch"),
-        bundleSha: reqSqlStr(r, "bundle_sha"),
-      };
-    });
+    .map((r) => ({
+      scope: reqSqlStr(r, "scope"),
+      stateDigest: reqSqlStr(r, "state_digest"),
+      cas: reqSqlStr(r, "cas"),
+      readEpoch: reqSqlNum(r, "read_epoch"),
+      bundleSha: reqSqlStr(r, "bundle_sha"),
+    }));
 }
 
 function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
   const row = db
     .query<SqlRecord, string[]>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
     .get(scope, stateDigest);
   if (row === null || row === undefined) return null;
-  return reqSqlStr(asSqlRecord(row), "entities_json");
+  return reqSqlStr(row, "entities_json");
 }
 
 function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
   if (scopeOrPrefix.length === 0) return [];
   return db
     .query<SqlRecord, string[]>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
     .all(scopeOrPrefix, prefixUpper(scopeOrPrefix))
-    .map((row) => {
-      const r = asSqlRecord(row);
-      return { scope: reqSqlStr(r, "scope"), metaJson: reqSqlStr(r, "meta_json") };
-    });
+    .map((r) => ({ scope: reqSqlStr(r, "scope"), metaJson: reqSqlStr(r, "meta_json") }));
 }
@@ -134,7 +130,7 @@ function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Databa
   try {
     db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
     const verRow = db.query<SqlRecord, string[]>("PRAGMA user_version").get();
-    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(asSqlRecord(verRow), "user_version") : 0;
+    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(verRow, "user_version") : 0;
```

```diff
--- a/packages/surface/src/inspect-projection.core.ts
+++ b/packages/surface/src/inspect-projection.core.ts
@@ -158,7 +158,7 @@ export function projectInspectTurn(row: JournalRow, registry: RegistryJson | nul
     state_diff_json: row.state_diff_json,
     remedy: derived.remedy,
     next_command: derived.next_command,
-    ...(reqRight !== undefined ? { required_right: reqRight, ...(permit != null ? { held_rights: permit.rights } : {}) } : {}),
+    ...(reqRight !== undefined ? { required_right: reqRight, ...(permit !== null && permit !== undefined ? { held_rights: permit.rights } : {}) } : {}),
   };
 }
```

```diff
--- a/packages/surface/src/dyffr-options.core.ts
+++ b/packages/surface/src/dyffr-options.core.ts
@@ -5,7 +5,6 @@ import {
   PRINCIPALS,
   RUNTIME_ENVS,
-  type RuntimeEnv,
   type ScaffoldTargetKind,
   TAINT_VALUES,
   canonicalizeJcs,
@@ -74,7 +73,7 @@ function parseScaffoldKind(r: ReturnType<typeof createOptionReader>): ScaffoldTa
 function buildOptionsFromInput(input: TransportInvocationInput): VerbCommandOptions {
   const r = createOptionReader(input);
   return {
-    env: r.strIn("env", RUNTIME_ENVS) satisfies RuntimeEnv | undefined,
+    env: r.strIn("env", RUNTIME_ENVS),
```

```diff
--- a/packages/surface/src/rpc-http.adapter.ts
+++ b/packages/surface/src/rpc-http.adapter.ts
@@ -43,14 +43,29 @@ const DOMAIN_HTTP_STATUS: Readonly<Record<string, number>> = {
   E_SCOPE_DENIED: 403,
   E_TAINT_REJECTED: 403,
   E_CAS_DRIFT: 409,
   E_STALE_FENCE: 409,
+  E_SCHEMA_DRIFT: 409,
+  E_HIDDEN_TARGET: 409,
+  E_FIELD_MASKED: 409,
+  E_ENV_MISMATCH: 409,
+  E_MIRROR_FENCED: 409,
   E_EGRESS_OVERFLOW: 413,
+  E_PREFETCH_OVERFLOW: 413,
   E_IO_RATE_LIMIT: 429,
   E_THRASH_COOLDOWN: 429,
+  E_QUEUE_FULL: 429,
+  E_BUDGET_EXHAUSTED: 429,
   E_CONTRACT_VIOLATION: 400,
   E_NEEDS_INPUT: 400,
   E_BANNED_FLAG: 400,
+  E_VERIFY_COMPILE: 400,
+  E_VERIFY_AST: 400,
+  E_VERIFY_DETERMINISM: 400,
+  E_VERIFY_VIEW: 400,
+  E_VERIFY_SCENARIO: 400,
+  E_VERIFY_RESOURCE: 400,
+  E_VERIFY_SCOPE: 400,
+  E_MISSING_SECRET: 503,
+  E_APPROVAL_REQUIRED: 202,
+  E_IO_AMBIGUOUS: 202,
   E_WAIT_PARKED: 202,
 };
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -80,6 +80,14 @@ function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundl
   return bundleDir;
 }
 
+function fixtureViewIds(fixResolved: ResolvedFixtureTarget): Readonly<Record<string, string>> {
+  const bindings = {
+    ...(fixResolved.cellEntry.prefetch ?? {}),
+    ...(fixResolved.cellEntry.messages[fixResolved.fixture.message]?.prefetch ?? {}),
+  };
+  return Object.fromEntries(Object.entries(bindings).map(([slot, binding]) => [slot, binding.view_id]));
+}
+
 async function runDryRunEmit(
@@ -104,7 +112,9 @@ async function runDryRunEmit(
     taint: fixResolved?.fixture.taint ?? auth.taint,
     preStateOverride,
     preStateSource,
-    prefetchedOverride: fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched, sha256Hex) : undefined,
+    prefetchedOverride:
+      fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched, sha256Hex, fixtureViewIds(fixResolved)) : undefined,
     sourceSchemaVer: fixResolved?.fixture.schema_ver,
     expectedEpoch: opts.expectedEpoch,
     tsOverride: fixResolved?.fixture.ts,
```

```diff
--- a/packages/surface/src/data.wire.ts
+++ b/packages/surface/src/data.wire.ts
@@ -14,6 +14,7 @@ import {
   FROZEN_LIMITS,
   assertSafeRelativePath,
   createCapcliError,
+  findDiagnosticCode,
   parseJcs,
 } from "@capcli/protocol";
@@ -138,7 +139,15 @@ export async function runDataVerb(
       if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "reconcile-io requires root scope");
       if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "data reconcile-io requires --confirm");
       const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
-      const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
+      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
+      const reconciled =
+        (opts.resolution ?? "ok") === "ok"
+          ? reconcileAmbiguousIo(store, { ioId: target, resolution: "ok", ...(payload !== undefined ? { payload } : {}) })
+          : reconcileAmbiguousIo(store, {
+              ioId: target,
+              resolution: "fail",
+              ...(errCode !== undefined ? { errorCode: errCode } : {}),
+            });
       if (!reconciled)
```

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -13,8 +13,8 @@ const effectLits = (kinds: readonly string[]): string => kinds.map((k) => `{ kin
 const FROM_CORR_RENDERERS: Readonly<Record<ScaffoldTargetKind, (name: string, payload: string, effectKinds: readonly string[]) => string>> =
   {
     fixture: (name, payload, effectKinds) =>
-      `export const fixture = { name: ${idLit(name)}, golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [${effectLits(effectKinds)}] } as const;\n`,
-    mock: (name, payload) => `export const mock = { name: ${idLit(name)}, simMock: ${payload} } as const;\n`,
+      `export const fixture = { name: ${idLit(name)}, golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [${effectLits(effectKinds)}] };\n`,
+    mock: (name, payload) => `export const mock = { name: ${idLit(name)}, simMock: ${payload} };\n`,
```

```diff
--- a/examples/escrow-system/cells/buyer_profile.ts
+++ b/examples/escrow-system/cells/buyer_profile.ts
@@ -1,11 +1,11 @@
 import { cell, s } from "@capcli/sdk";
 
-const buyerFields = {
+const buyerFields = () => ({
   account_id: s.string(),
   blocked: s.boolean(),
   manual_review: s.boolean(),
   tier: s.enum(["standard", "vip"]),
-};
+});
 
 export const { manifest, handle, fixtures } = cell("buyer_profile")
   .doc("Buyer risk posture & manual-review flags keyed by account_id")
@@ -13,15 +13,15 @@ export const { manifest, handle, fixtures } = cell("buyer_profile")
   .partitioned("account_id")
   .state(
     s.object({
-      ...buyerFields,
-      blocked: buyerFields.blocked.index().doc("Hard block prevents new escrow creation"),
-      manual_review: buyerFields.manual_review.index().doc("Forces steward approval before capture"),
+      ...buyerFields(),
+      blocked: s.boolean().index().doc("Hard block prevents new escrow creation"),
+      manual_review: s.boolean().index().doc("Forces steward approval before capture"),
     }),
   )
   .rights([])
   .messages({
     upsert: {
-      schema: s.object(buyerFields),
+      schema: s.object(buyerFields()),
       requireClean: true,
     },
   })
```

```diff
--- a/examples/escrow-system/cells/ledger.ts
+++ b/examples/escrow-system/cells/ledger.ts
@@ -70,7 +70,7 @@ export const { manifest, handle, fixtures } = cell("ledger")
       state: null,
       message: "reserve",
-      payload: { order_id: "ord_1", amount_cents: 100 },
+      payload: { order_id: "ord_1", amount_cents: int(100) },
       expectEffects: [{ kind: "Mutate" }, { kind: "Send", target: "escrow_order:ord_1.ledger_reserved" }],
     }),
     f.turn({
       name: "release_from_reserved",
       golden: false,
-      state: { status: "reserved", amount_cents: 100, hold_id: "h_1" },
+      state: { status: "reserved", amount_cents: int(100), hold_id: "h_1" },
       message: "release",
```

```diff
--- a/examples/escrow-system/cells/notify.ts
+++ b/examples/escrow-system/cells/notify.ts
@@ -16,7 +16,9 @@ export const { manifest, handle, fixtures } = cell("notify")
     },
   })
   .handlers({
-    slack_ack: ({ payload, ctx }) => (!payload.ok || !payload.data?.ok ? [ctx.fail(payload.error_code ?? "slack_post_failed")] : []),
+    slack_ack: ({ payload, ctx }) =>
+      !payload.ok ? [ctx.fail(payload.error_code)] : !payload.data.ok ? [ctx.fail("slack_post_failed")] : [],
   })
```

```diff
--- a/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
+++ b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
@@ -3,8 +3,8 @@ import type { Effect } from "@capcli/protocol";
 import { int } from "@capcli/sdk";
 import type { EscrowOrderState } from "../src/logic";
 
-const EMPTY_RISK_ROWS: readonly Views["buyer_risk_profile"]["row"][] = [];
-const EMPTY_POLICY_ROWS: readonly Views["risk_policy_current"]["row"][] = [];
+const emptyRiskRows = (): readonly Views["buyer_risk_profile"]["row"][] => [];
+const emptyPolicyRows = (): readonly Views["risk_policy_current"]["row"][] => [];
 
 const orderState = (
@@ -39,7 +39,7 @@ export const highValueApprovalFixture = () => ({
   state: orderState("reserved", "acct_9", "", 150_000, 142_500, "corr_1", 2),
   message: "stripe_intent_ready" as const,
   payload: { ok: true as const, data: { id: "pi_999", client_secret: "sk_test_999" } },
-  prefetched: { risk: { items: EMPTY_RISK_ROWS }, policy: { items: EMPTY_POLICY_ROWS } },
+  prefetched: { risk: { items: emptyRiskRows() }, policy: { items: emptyPolicyRows() } },
   expectEffects: mutateSendCancelSend("topic.escrow_event"),
 });
```

```diff
--- a/examples/escrow-system/cells/escrow_order/src/saga.ts
+++ b/examples/escrow-system/cells/escrow_order/src/saga.ts
@@ -54,7 +54,7 @@ export function reserveLedgerEffects(ctx: SagaCtx, orderId: string, gross: Int,
   return ctx.awaitSend(
     "ledger.reserve",
     { order_id: orderId, amount_cents: gross },
-    { ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve"), ...(precondition !== undefined ? { precondition } : {}) },
+    { ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve"), precondition },
   );
 }
```

```diff
--- a/examples/escrow-system/cells/escrow_order/index.ts
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -35,8 +35,6 @@ import {
 type TransitionState = "null" | EscrowStatus;
 const tr = (to: EscrowStatus, froms: readonly TransitionState[]) => froms.map((from) => [from, to] as const);
 const pr = (from: TransitionState, tos: readonly EscrowStatus[]) => tos.map((to) => [from, to] as const);
-const clean = { requireClean: true } as const;
-const unclean = { requireClean: false } as const;
 const findBuyerRisk = (items: readonly JcsRow[], accountId: string): BuyerRiskRow | undefined =>
   readBuyerRisk(items.find((r) => r["account_id"] === accountId));
 
@@ -62,8 +60,8 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
   .messages({
     checkout_submitted: {
       schema: checkoutSchema,
-      prefetch: { risk: ["buyer_risk_profile", (p: CellMessages["escrow_order.checkout_submitted"]) => ({ account_id: p.buyer_account_id })] },
-      ...clean,
+      prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
+      requireClean: true,
       transitions: [
         ["null", "awaiting_payment"],
         ["awaiting_payment", "awaiting_payment"],
@@ -73,19 +71,14 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
     },
     ledger_reserved: {
       schema: reservedSchema,
-      ...clean,
+      requireClean: true,
       transitions: pr("awaiting_payment", ["reserved", "failed"]),
     },
     stripe_intent_ready: {
       schema: intentSchema,
       prefetch: {
-        risk: [
-          "buyer_risk_profile",
-          (_p: CellMessages["escrow_order.stripe_intent_ready"], state: EscrowOrderState | null) => ({
-            account_id: state?.buyer.account_id ?? "",
-          }),
-        ],
+        risk: ["buyer_risk_profile", (_p, state) => ({ account_id: state?.buyer.account_id ?? "" })],
         policy: ["risk_policy_current", () => ({})],
       },
-      ...unclean,
+      requireClean: false,
       transitions: tr("awaiting_approval", ["reserved"]).concat(tr("failed", ["reserved"])),
     },
@@ -127,7 +120,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
     stripe_intent_ready: ({ state, payload, views, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       if (state.status !== "reserved") return [];
-      if (!payload.ok || !payload.data?.id) return failAndReleaseEffects(ctx, state);
+      if (!payload.ok || !payload.data.id) return failAndReleaseEffects(ctx, state);
       const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
       const reason = approvalReason(
         readRiskPolicy(views.policy?.items[0]),
@@ -155,7 +148,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
     stripe_captured: ({ state, payload, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       if (isTerminalStatus(state.status) || state.status === "webhook_received") return [];
-      if (!payload.ok || payload.data?.status !== "succeeded") return failAndReleaseEffects(ctx, state);
+      if (!payload.ok || payload.data.status !== "succeeded") return failAndReleaseEffects(ctx, state);
       return captureCommitEffects(ctx, state, state.escrow, "order_captured");
     },
@@ -181,7 +174,7 @@ export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("e
       if (payload.decision === "commit") return captureCommitEffects(ctx, state, state.escrow, "webhook_captured_committed");
       return failAndReleaseEffects(ctx, state, "webhook_capture_rejected");
     },
-    stripe_terminal_reply: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_failed")] : []),
+    stripe_terminal_reply: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code)] : []),
```

*(Also replace remaining `...clean` / `...unclean` spreads on `steward_approved`, `stripe_captured`, `stripe_webhook_captured`, `reconcile_webhook`, `stripe_terminal_reply`, `saga_timeout`, and `fraud_flagged` with explicit `requireClean: true` / `requireClean: false`, and drop the now-unused `type { CellMessages } from "@capcli/contracts"` import in `escrow_order/index.ts`.)*

---

### Follow-Up Refactor Commits (Keep Separate From Semantic Fixes)
1. **Delete 4-layer pass-through bloat in `packages/surface`:** Remove `{adapter,surface,bare,core}-exports.wire.ts`; re-export directly from `packages/surface/src/index.ts`.
2. **Collapse duplicate CLI/surface arg validators:** Move one canonical verb/flag rule table into `packages/protocol/src/commands.core.ts` and delete duplicated checks in `cli/src/args.core.ts`, `surface/src/{data.wire,permit-args.core,views.wire,surface-apply.wire,surface-policy.core}.ts`.

**Done (4/4).** Run `bun run typecheck && bash examples/escrow-system/e2e.sh`—note `notify.ts` line 19 in the diff avoids nested ternaries if Biome/pure-checks complains by writing `if (!payload.ok) return [ctx.fail(payload.error_code)]; return payload.data.ok ? [] : [ctx.fail("slack_post_failed")];`.


**No.** Auditing Parts 1–4 against the compiler and `verify` caught **6 real bugs/compile breaks** in our own diffs, **2 leftover note-only edits**, and **3 deliberate non-changes**. Apply this fix-up patch right after Parts 1–4:

---

### Fix-Up Patch (Closes Every Catch in Parts 1–4)

```diff
--- a/packages/engine/src/dispatch-admission.core.ts
+++ b/packages/engine/src/dispatch-admission.core.ts
@@ -12,7 +12,6 @@ import {
   createCapcliError,
   decodePreconditionCore,
   deriveTurnUuidCore,
-  extractPartitionKeyFromPayload,
   isJcsObject,
   parseJcs,
   parseSignalTarget,
```

```diff
--- a/packages/engine/src/sqlite-signals-claim.wire.ts
+++ b/packages/engine/src/sqlite-signals-claim.wire.ts
@@ -7,7 +7,6 @@ import {
   parseJcs,
   parseSignalTarget,
 } from "@capcli/protocol";
-import { safeParseTargetCellPartsCore } from "./dispatch-admission.core";
 import type { RawTurnRows } from "./driver.types";
 import type { EngineRegistry } from "./engine-registry.types";
 import { parseEngineRegistryCore } from "./registry.core";
```

```diff
--- a/packages/engine/src/io-exec.wire.ts
+++ b/packages/engine/src/io-exec.wire.ts
@@ -113,7 +113,7 @@ function finalizeIoResponse(
     }
   }
   if (baseResult.status === "done") {
     const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
-    if (resErrors.length > 0 && !(response.status === 204 && response.body.length === 0)) {
+    if (resErrors.length > 0) {
       return failOutbox(store, outboxId, "E_CONTRACT_VIOLATION", nowMs, response.status);
     }
   }
```

*(Skipping validation on empty 204 would emit `{ ok: true, data: null }`, which later fails `validateIoReply` on admission whenever `opSpec.res` is an object schema. Failing the outbox cleanly fixes the daemon-brick bug without breaking `IoReply` soundness.)*

```diff
--- a/packages/governance/src/sql-proof.core.ts
+++ b/packages/governance/src/sql-proof.core.ts
@@ -74,8 +74,8 @@ const projColType = (proj: Proj, type: ColType, lookup: SchemaPathLookup | null)
   return lookup !== null ? colTypeOfSchema(lookup.node) : type;
 };
 
-const projColValues = (lookup: SchemaPathLookup | null): readonly (string | number | boolean)[] | undefined => {
-  if (lookup === null) return undefined;
+const projColValues = (proj: Proj, lookup: SchemaPathLookup | null): readonly (string | number | boolean)[] | undefined => {
+  if (lookup === null || unwrap(proj.expr).k === "cast") return undefined;
   if (lookup.node.kind === "enum") return lookup.node.values;
   return lookup.node.kind === "literal" ? [lookup.node.value] : undefined;
 };
@@ -87,9 +87,10 @@ const buildCols = (
   cteCols: ReadonlyMap<string, RegistryViewColumn>,
 ): readonly RegistryViewColumn[] =>
   projEntries.map(({ proj, type }) => {
     const lookup = jsonLookupFor(proj, cellSchema);
-    const inherited = unwrap(proj.expr).k === "col" ? cteCols.get(proj.alias) : undefined;
-    if (inherited !== undefined) return { ...inherited, field_class: proj.alias === keyCol ? "key" : inherited.field_class };
-    const values = projColValues(lookup);
+    const expr = unwrap(proj.expr);
+    const inherited = expr.k === "col" ? cteCols.get(expr.name) : undefined;
+    if (inherited !== undefined) return { ...inherited, name: proj.alias, field_class: proj.alias === keyCol ? "key" : inherited.field_class };
+    const values = projColValues(proj, lookup);
     return {
       name: proj.alias,
       type: projColType(proj, type, lookup),
```

```diff
--- a/packages/governance/src/scenario-run.wire.ts
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -21,6 +21,7 @@ import {
   type ViewDefinition,
   canonicalizeJcs,
   createCapcliError,
+  findDiagnosticCode,
   FROZEN_LIMITS,
   parseSignalTarget,
   validateSchemaNode,
@@ -112,11 +113,20 @@ export function createScenarioHarness(
         failScenario(`view ${viewId} limit must be integer 1..${FROZEN_LIMITS.MAX_VIEW_ROWS}`);
       limit = rawLimit;
     }
-    const afterKey = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : undefined;
+    let afterKey = typeof rawCursor === "string" && rawCursor.length > 0 ? rawCursor : undefined;
     const queryParams = Object.fromEntries(Object.entries(params).filter(([k]) => k !== "limit" && k !== "cursor"));
+    let boundParams: JcsObject = queryParams;
+    if (afterKey !== undefined && def.priorityCol !== undefined) {
+      const match = /^(-?\d+(?:\.\d+)?):(.+)$/.exec(afterKey);
+      if (match === null || match[1] === undefined || match[2] === undefined)
+        failScenario(`invalid priority cursor ${JSON.stringify(afterKey)} for view ${viewId}`);
+      afterKey = match[2];
+      boundParams = { ...queryParams, cursor_priority: Number(match[1]) };
+    }
     const env = executeViewQuery(store, def, {
       scopeKey: targetScope,
-      params: queryParams,
+      params: boundParams,
       ...(limit !== undefined ? { limit } : {}),
       ...(afterKey !== undefined ? { afterKey } : {}),
     });
@@ -159,10 +169,11 @@ export function createScenarioHarness(
       });
       if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
+      const errCode = typeof payload === "string" ? findDiagnosticCode(payload) : undefined;
       reconcileAmbiguousIo(
         store,
         resolution === "ok"
           ? { ioId, resolution: "ok", ...(payload !== undefined ? { payload } : {}) }
-          : { ioId, resolution: "fail", ...(typeof payload === "string" ? { errorCode: payload } : {}) },
+          : { ioId, resolution: "fail", ...(errCode !== undefined ? { errorCode: errCode } : {}) },
         clock,
       );
     },
```

```diff
--- a/examples/escrow-system/cells/notify.ts
+++ b/examples/escrow-system/cells/notify.ts
@@ -16,8 +16,10 @@ export const { manifest, handle, fixtures } = cell("notify")
     },
   })
   .handlers({
-    slack_ack: ({ payload, ctx }) =>
-      !payload.ok ? [ctx.fail(payload.error_code)] : !payload.data.ok ? [ctx.fail("slack_post_failed")] : [],
+    slack_ack: ({ payload, ctx }) => {
+      if (!payload.ok) return [ctx.fail(payload.error_code)];
+      return payload.data.ok ? [] : [ctx.fail("slack_post_failed")];
+    },
   })
```

---

### Remaining Mandatory Step + Remaining Known Gaps
1. **Must run after patching:** `examples/escrow-system/cells/escrow_order/index.ts` still has prose-noted edits to execute inline (replace the other 7 `...clean`/`...unclean` spreads with explicit `requireClean: true`/`false`, drop unused `type { CellMessages }` import).
2. **Must regenerate:** Run `capcli verify --contracts-only` and copy `.capcli/worktree/contracts.d.ts` over committed `examples/escrow-system/contracts.d.ts`—otherwise `starterDriftDiags` fails on the newly-honest `gross_cents: (Int) | null`, `status` union, and `tier` union.
3. **One more real architecture duplication (not patched here):** `parsePriorityCursor` lives in `surface/src/args.core.ts` AND now inline in `governance/src/scenario-run.wire.ts` because `governance` cannot import `surface`. Move it once into `packages/protocol/src/grammar.core.ts` in the cleanup PR alongside:
   * Deleting `packages/surface/src/{adapter,surface,bare,core}-exports.wire.ts` (400+ LOC of `Parameters`/`ReturnType` pass-through bloat).
   * Collapsing `cli/src/args.core.ts` vs `surface/src/{data.wire,permit-args.core,views.wire,surface-apply.wire,surface-policy.core}.ts`.
   * Replacing `verify-run.wire.ts:starterDriftDiags` 7-regex normalizer with exact string equality once `contracts.d.ts` is generated cleanly.
4. **3 deliberate non-changes (would require breaking DSL/contract redesign, not surgical patches):**
   * `s.ref` branding (`Ref<TCell>` forces `ref("acct_1")` wrappers at every literal call site like `int()`).
   * `CellContext.io` `replyTo` op provenance (requires phantom op-tag brand on `IoReply`, and `escrow_order` is already at the `10/10` message ceiling so `stripe_terminal_reply` must still handle both `refund` and `cancel_intent`).
   * `scenario().assertCell` locking singletons to `"_singleton"` (requires adding a 6th `CellModes` interface to `@capcli/contracts`).

Also note: `packages/sdk/src/builder.types.ts` `CellBuilder.messages` intersection inference **must** be verified directly with `bun run typecheck` across TS 5.7—specifically confirm `checkout_submitted.prefetch.risk[1]` infers `(p: CheckoutPayload)` without collapsing `TNextMsgs[K]` to `Omit<CellMessageShape, "prefetch">`. Everything else is strictly airtight.

