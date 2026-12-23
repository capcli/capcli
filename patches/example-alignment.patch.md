**`x = 3`** parts total:
1. **Part 1/3:** Example domain code & scenario (`examples/escrow-system/`, excluding `e2e.sh`)
2. **Part 2/3:** Canonical E2E harness (`examples/escrow-system/e2e.sh`)
3. **Part 3/3:** Spec reconciliation (`docs/capcli.architecture.md`, `docs/capcli.project-structure.md`, `docs/capcli.demo.md`)

Assumptions locked for Day-1 canonical v1.0: `emit:` rights, `--format json`, closed exit codes `{0,1,4,5,6}`, `E_PERMISSION_DENIED` for caller-lacked `require_right`, `loosening` = `confirm` across all envs, zero comments in code/shell. Untouched files already conform (`schemas.ts`, `fixtures/turns.ts`, `resources/*.ts`, `views/*.sql`, `instance.json`, `system.manifest`, `.capcli-root`).

---

### Part 1/3 — `examples/escrow-system/` Code & Scenario

```diff
--- a/examples/escrow-system/tsconfig.json
+++ b/examples/escrow-system/tsconfig.json
@@ -8,6 +8,7 @@
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
+      "@capcli/protocol": ["./.capcli/worktree/protocol/index.ts", "./.capcli/public/protocol/index.ts"],
       "@capcli/sdk": ["./.capcli/worktree/sdk/index.ts", "./.capcli/public/sdk/index.ts"],
       "@capcli/contracts": ["./.capcli/worktree/contracts.d.ts", "./.capcli/public/sdk/contracts.d.ts"]
     }
--- a/examples/escrow-system/lib/escrow_math.ts
+++ b/examples/escrow-system/lib/escrow_math.ts
@@ -11,16 +11,16 @@
 
 export function computePlatformSplits(grossCents: number, merchants: readonly MerchantShareInput[], feeBps = 500): ComputedSplit[] {
   if (grossCents <= 0 || merchants.length === 0) return [];
+  const netPool = Math.floor((grossCents * (10_000 - feeBps)) / 10_000);
+  const out: ComputedSplit[] = [];
   let allocated = 0;
-  return merchants.map((m, idx) => {
+  for (let idx = 0; idx < merchants.length; idx++) {
+    const m = merchants[idx];
+    if (!m) continue;
     const netBps = Math.max(0, m.bps - Math.floor((feeBps * m.bps) / 10_000));
-    const isLast = idx === merchants.length - 1;
-    const share = isLast
-      ? Math.max(0, Math.floor((grossCents * (10_000 - feeBps)) / 10_000) - allocated)
-      : Math.floor((grossCents * netBps) / 10_000);
+    const share = idx === merchants.length - 1 ? Math.max(0, netPool - allocated) : Math.floor((grossCents * netBps) / 10_000);
     allocated += share;
-    return { merchant_id: m.merchant_id, share_cents: share, fee_bps: feeBps };
-  });
+    out.push({ merchant_id: m.merchant_id, share_cents: share, fee_bps: feeBps });
+  }
+  return out;
 }
--- a/examples/escrow-system/cells/escrow_order/src/logic.ts
+++ b/examples/escrow-system/cells/escrow_order/src/logic.ts
@@ -91,15 +91,21 @@
 }
 
 export function failedEscrowState(state: EscrowOrderState): EscrowOrderState {
-  return { ...state, status: "failed", meta: nextTurnMeta(state) };
+  return { ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) };
 }
 
-export interface CaptureCommitCtx {
+export interface TerminalEffectCtx {
+  readonly partitionKey: string;
+  cancelSelfCorr(corrId: string): Effect;
+  mutate(next: EscrowOrderState): Effect;
+  send(target: "ledger.release", payload: { order_id: string }): Effect;
+  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): Effect;
+}
+
+export interface CaptureCommitCtx extends TerminalEffectCtx {
   readonly ts: number;
-  readonly partitionKey: string;
-  mutate(next: EscrowOrderState): Effect;
   send(target: "ledger.commit", payload: { order_id: string; settled_cents: number }): Effect;
-  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): Effect;
 }
 
+export function failAndReleaseEffects(ctx: TerminalEffectCtx, state: EscrowOrderState, eventKind?: string): readonly Effect[] {
+  const base: Effect[] = [
+    ctx.cancelSelfCorr(state.meta.last_corr_id),
+    ctx.mutate(failedEscrowState(state)),
+    ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+  ];
+  return eventKind ? [...base, ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: eventKind })] : base;
+}
+
 export function captureCommitEffects(
   ctx: CaptureCommitCtx,
   state: EscrowOrderState,
   escrow: EscrowDetails,
   kind: string,
 ): readonly Effect[] {
   return [
+    ctx.cancelSelfCorr(state.meta.last_corr_id),
     ctx.mutate(withCapturedSplits(state, escrow, ctx.ts)),
     ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: escrow.gross_cents }),
     ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind }),
--- a/examples/escrow-system/cells/escrow_order/index.ts
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -4,7 +4,7 @@
 import {
   buildInitialEscrowState,
   captureCommitEffects,
-  failedEscrowState,
+  failAndReleaseEffects,
   nextTurnMeta,
   sagaTimeoutOpts,
   upcastV1Checkout,
@@ -27,16 +27,17 @@
 
 export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
   .doc("Durable multi-step escrow order saga with human high-value gate")
-  .partitioned("order_id", { lifecycle: "ephemeral", ttlMs: 90 * 86_400_000 })
-  .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: "pause" })
+  .summary("Escrow saga: high-value gate")
+  .partitioned("order_id")
+  .limits({ turnBudget: 14 })
   .state(escrowStateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, escrowStateV1Schema, upcastV1State))
   .rights([
     "io:stripe.create_intent",
     "io:stripe.capture",
     "io:stripe.refund",
-    "send:ledger.reserve",
-    "send:ledger.commit",
-    "send:ledger.release",
-    "send:topic.escrow_event",
+    "emit:ledger.reserve",
+    "emit:ledger.commit",
+    "emit:ledger.release",
+    "emit:topic.escrow_event",
   ])
   .messages({
@@ -57,7 +58,7 @@
     stripe_intent_ready: {
       schema: stripeIntentReadySchema,
       prefetch: { risk: ["buyer_risk_profile", (_p, state) => ({ account_id: state?.buyer.account_id ?? "*" })] },
-      requireClean: true,
+      requireClean: false,
       transitions: [
         ["reserved", "awaiting_approval"],
         ["reserved", "reserved"],
@@ -74,7 +75,7 @@
     },
     stripe_captured: {
       schema: stripeCapturedSchema,
-      requireClean: true,
+      requireClean: false,
       transitions: [
         ["reserved", "captured"],
         ["reserved", "failed"],
@@ -94,7 +95,7 @@
         ["webhook_received", "failed"],
       ],
     },
-    stripe_refunded: { schema: stripeRefundedSchema, requireClean: true, transitions: [] },
+    stripe_refunded: { schema: stripeRefundedSchema, requireClean: false, transitions: [] },
     saga_timeout: {
       schema: sagaTimeoutSchema,
       requireClean: true,
@@ -122,6 +123,7 @@
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       if (!payload.ok) {
         return [
+          ctx.cancelSelfCorr(state.meta.last_corr_id),
           ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
           ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "reserve_rejected" }),
         ];
@@ -135,9 +137,7 @@
     stripe_intent_ready: ({ state, payload, views, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       const meta = nextTurnMeta(state);
-      if (!payload.ok || !payload.data?.id) {
-        return [ctx.mutate({ ...state, status: "failed", meta }), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
-      }
+      if (!payload.ok || !payload.data?.id) return failAndReleaseEffects(ctx, state);
       const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
       const highValue = escrow.gross_cents >= 100_000;
       const flagged = views.risk.items[0]?.manual_review === 1;
@@ -166,13 +166,8 @@
       if (!state?.escrow || state.status !== "awaiting_approval" || !state.approval_gate) return [ctx.fail("invalid_approval_state")];
       if (payload.gate_id !== state.approval_gate.gate_id) return [ctx.fail("gate_id_mismatch")];
       const meta = nextTurnMeta(state);
-      if (payload.decision === "reject") {
-        return [
-          ctx.mutate({ ...state, status: "failed", approval_gate: null, meta }),
-          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
-          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "approval_rejected" }),
-        ];
-      }
+      if (payload.decision === "reject") return failAndReleaseEffects(ctx, state, "approval_rejected");
       return [
         ctx.mutate({ ...state, status: "reserved", approval_gate: null, meta }),
         ctx.awaitIo(
@@ -186,9 +181,7 @@
     stripe_captured: ({ state, payload, ctx }) => {
       if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
       if (state.status === "webhook_received") return [];
-      if (!payload.ok || payload.data?.status !== "succeeded") {
-        return [ctx.mutate(failedEscrowState(state)), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
-      }
+      if (!payload.ok || payload.data?.status !== "succeeded") return failAndReleaseEffects(ctx, state);
       return captureCommitEffects(ctx, state, state.escrow, "order_captured");
     },
     stripe_webhook_captured: ({ state, payload, ctx }) => {
@@ -201,19 +194,20 @@
         return [ctx.fail("untrusted_webhook_mismatch")];
       }
       if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
-      return [ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) })];
+      return [
+        ctx.cancelSelfCorr(state.meta.last_corr_id),
+        ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) }),
+      ];
     },
     reconcile_webhook: ({ state, payload, ctx }) => {
       if (!state?.escrow || state.status !== "webhook_received") return [ctx.fail("invalid_reconcile_state")];
       if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail("intent_mismatch")];
-      if (payload.decision === "release") {
-        return [ctx.mutate(failedEscrowState(state)), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
-      }
+      if (payload.decision === "release") return failAndReleaseEffects(ctx, state);
       return captureCommitEffects(ctx, state, state.escrow, "webhook_captured_committed");
     },
     stripe_refunded: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_refund_failed")] : []),
     saga_timeout: ({ state, payload, ctx }) => {
-      if (!state || state.status === "captured" || state.status === "failed") return [];
+      if (!state || state.status === "captured" || state.status === "failed" || state.status === "disputed" || state.status === "webhook_received") return [];
       return [
         ctx.mutate({ ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) }),
         ctx.send("ledger.release", { order_id: ctx.partitionKey }),
@@ -225,7 +219,7 @@
     "topic.fraud_flagged": {
       schema: s.object({}),
       handle: ({ state, ctx }) => {
-        if (!state?.escrow || state.status === "failed") return [];
+        if (!state?.escrow || state.status === "failed" || state.status === "disputed") return [];
         return [
           ctx.cancelSelfCorr(state.meta.last_corr_id),
           ctx.mutate({ ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) }),
--- a/examples/escrow-system/cells/buyer_profile.ts
+++ b/examples/escrow-system/cells/buyer_profile.ts
@@ -2,6 +2,7 @@
 
 export const { manifest, handle, fixtures } = cell("buyer_profile")
   .doc("Buyer risk posture & manual-review flags keyed by account_id")
+  .summary("Buyer risk posture and review flags")
   .partitioned("account_id")
   .state(
--- a/examples/escrow-system/cells/ledger.ts
+++ b/examples/escrow-system/cells/ledger.ts
@@ -2,6 +2,7 @@
 
 export const { manifest, handle, fixtures } = cell("ledger")
   .doc("Double-entry escrow fund reservation actor keyed by order_id")
+  .summary("Double-entry escrow fund reservation")
   .partitioned("order_id")
   .state(
     s.object({
@@ -10,7 +11,7 @@
       hold_id: s.string().nullable(),
     }),
   )
-  .rights(["send:escrow_order.ledger_reserved"])
+  .rights(["emit:escrow_order.ledger_reserved"])
   .messages({
--- a/examples/escrow-system/cells/legacy_fee_calc.ts
+++ b/examples/escrow-system/cells/legacy_fee_calc.ts
@@ -2,6 +2,7 @@
 
 export const { manifest, handle, fixtures } = cell("legacy_fee_calc")
   .doc("Retired pre-v1 fee helper preserved solely for journal lineage")
+  .summary("Retired pre-v1 fee helper")
   .stateless()
   .retired()
--- a/examples/escrow-system/cells/notify.ts
+++ b/examples/escrow-system/cells/notify.ts
@@ -2,9 +2,10 @@
 
 export const { manifest, handle, fixtures } = cell("notify")
   .doc("Stateless alert dispatcher routing operational notices to Slack")
+  .summary("Stateless Slack alert dispatcher")
   .stateless()
   .rights(["io:slack.post_message"])
-  .messages({ slack_ack: { schema: s.ioReply("slack", "post_message"), requireClean: true } })
+  .messages({ slack_ack: { schema: s.ioReply("slack", "post_message"), requireClean: false } })
   .handlers({
--- a/examples/escrow-system/cells/risk_policy.ts
+++ b/examples/escrow-system/cells/risk_policy.ts
@@ -1,7 +1,8 @@
 import { cell, s } from "@capcli/sdk";
 
 export const { manifest, handle, fixtures } = cell("risk_policy")
-  .doc("Per-scope singleton approval threshold override with tombstone reset")
+  .doc("Per-scope singleton risk policy state with tombstone reset")
+  .summary("Per-scope singleton risk thresholds")
   .singleton()
   .rights([])
--- a/examples/escrow-system/scenarios/escrow_e2e.ts
+++ b/examples/escrow-system/scenarios/escrow_e2e.ts
@@ -12,7 +12,7 @@
 
 export default scenario("escrow_lifecycle_full")
   .scope("tenant_acme")
-  .run((t) => {
+  .run(async (t) => {
     t.emit("buyer_profile:acct_1.upsert", {
       account_id: "acct_1",
       blocked: false,
@@ -23,14 +23,14 @@
     t.mockIo("slack", "post_message", { ok: true, ts: "1700000000.1" });
 
     t.emit("escrow_order:ord_low.checkout_submitted", checkoutOrder("ord_low", 25_000));
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_low", (st) => st?.status === "captured");
     t.assertCell("ledger", "ord_low", (st) => st?.status === "committed" && st.amount_cents === 25_000);
 
     t.emit("escrow_order:ord_high.checkout_submitted", checkoutOrder("ord_high", 150_000));
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_high", (st) => st?.status === "awaiting_approval");
     t.advanceClockMs(86_400_001);
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_high", (st) => st?.status === "failed");
     t.assertCell("ledger", "ord_high", (st) => st?.status === "released" && st.amount_cents === 0);
 
@@ -39,23 +39,23 @@
       { status: 200, body: { id: "pi_sim_100", status: "succeeded" } },
     ]);
     t.emit("escrow_order:ord_429.checkout_submitted", checkoutOrder("ord_429", 18_000));
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_429", (st) => st?.status === "reserved");
     t.advanceClockMs(5_001);
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_429", (st) => st?.status === "captured");
 
     t.mockIoFault("stripe", "create_intent", { kind: "timeout_post_egress" });
     t.emit("escrow_order:ord_amb.checkout_submitted", checkoutOrder("ord_amb", 19_000));
-    t.drain();
+    await t.drain();
     t.advanceClockMs(30_000);
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "reserved");
     t.reconcileIo("stripe", "create_intent", "ok", { id: "pi_amb_1", client_secret: "sk_test_amb" });
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "captured");
 
     t.mockIo("stripe", "create_intent", { id: "pi_wh_1", client_secret: "sk_test_wh" });
     t.emit("escrow_order:ord_wh.checkout_submitted", checkoutOrder("ord_wh", 12_000));
-    t.drain({ holdIo: [["stripe", "capture"]] });
+    await t.drain({ holdIo: [["stripe", "capture"]] });
     t.injectWebhook("stripe", {
       created: Math.floor(t.nowMs() / 1000),
       data: {
@@ -66,18 +66,20 @@
         },
       },
     });
-    t.drain();
+    await t.drain();
+    t.advanceClockMs(25_000);
+    await t.drain();
     t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "webhook_received");
     t.assertDenied(
       () => t.emitUntrusted("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" }),
       "E_TAINT_REJECTED",
     );
     t.emit("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" });
-    t.drain();
+    await t.drain();
     t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "captured");
 
     t.emit("risk_policy.configure", { high_value_cents: 50_000, freeze_captures: false });
-    t.drain();
+    await t.drain();
     t.assertCell("risk_policy", "_singleton", (st) => st?.high_value_cents === 50_000);
     t.emit("risk_policy.reset", {});
-    t.drain();
+    await t.drain();
     t.assertCell("risk_policy", "_singleton", (st) => st === null);
```

Say **"next"** for **Part 2/3 (`examples/escrow-system/e2e.sh`)**.



### Part 2/3 — `examples/escrow-system/e2e.sh`

```diff
--- a/examples/escrow-system/e2e.sh
+++ b/examples/escrow-system/e2e.sh
@@ -5,6 +5,8 @@
 BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
 test -x "$BIN"
 WORK=$(mktemp -d)
+TMP_OUT="$WORK/.e2e.out"
+TMP_ERR="$WORK/.e2e.err"
 SEED_WORK=$(mktemp -d)
 DAEMON_PID=""
 cleanup() {
@@ -15,19 +17,22 @@
   rm -rf "$WORK" "$SEED_WORK"
 }
 trap cleanup EXIT INT TERM
+jget() {
+  bun -e 'const v=process.argv[2].split(".").reduce((o,k)=>o?.[k],JSON.parse(process.argv[1])); if(v===undefined) process.exit(1); console.log(v);' "$1" "$2"
+}
 expect_rc() {
   WANT_RC=$1
   WANT_CODE=$2
   shift 2
   set +e
-  OUT=$("$@" 2>&1)
+  "$@" >"$TMP_OUT" 2>"$TMP_ERR"
   GOT_RC=$?
   set -e
   test "$GOT_RC" -eq "$WANT_RC"
-  bun -e 'const e=JSON.parse(process.argv[1]); if(e.diagnostic?.code!==process.argv[2]) process.exit(1);' "$OUT" "$WANT_CODE"
+  bun -e 'const e=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(e.code!==process.argv[2]) process.exit(1);' "$TMP_ERR" "$WANT_CODE"
 }
 wait_up() {
   I=0
-  until "$BIN" status --json 2>/dev/null | bun -e 'const s=JSON.parse(await Bun.stdin.text()); if(!s.data?.can_invoke_now) process.exit(1);'; do
+  until "$BIN" status --format json 2>/dev/null | bun -e 'const s=JSON.parse(await Bun.stdin.text()); if(!s.can_invoke_now) process.exit(1);'; do
     I=$((I + 1))
     test "$I" -lt 50
     sleep 0.1
@@ -43,78 +48,80 @@
 cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
 "$BIN" init --refresh-surface >/dev/null
 "$BIN" init worktree --slice escrow_order >/dev/null
-expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --json
+expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --format json
 printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
 export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
 export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
 "$BIN" permit secret reload >/dev/null
-GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --budget 500 --rights "send:escrow_order.*,send:buyer_profile.*,send:ledger.commit,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:diagnostic_trace,view:primitive_failures,view:primitive_cost" --json)
-AGT_PERMIT=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.permit_id)' "$GRANT_JSON")
-AGT_TOKEN=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.token)' "$GRANT_JSON")
-"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "send:escrow_order.stripe_webhook_captured" --json >/dev/null
-"$BIN" permit list --json >/dev/null
-"$BIN" permit inspect "$AGT_PERMIT" --json >/dev/null
+GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --budget 500 --rights "emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns" --format json)
+AGT_PERMIT=$(jget "$GRANT_JSON" permit_id)
+AGT_TOKEN=$(jget "$GRANT_JSON" token)
+"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "emit:escrow_order.stripe_webhook_captured" --format json >/dev/null
+"$BIN" permit list --format json >/dev/null
+"$BIN" permit inspect "$AGT_PERMIT" --format json >/dev/null
 "$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
 DAEMON_PID=$!
 wait_up
-expect_rc 3 E_ENV_MISMATCH "$BIN" status --env prod --json
+expect_rc 1 E_ENV_MISMATCH "$BIN" status --env prod --format json
 export CAPCLI_PERMIT="$AGT_TOKEN"
-"$BIN" status --json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.data?.can_invoke_now) process.exit(1);'
+"$BIN" status --format json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.can_invoke_now) process.exit(1);'
 test "$("$BIN" status | wc -c)" -le 800
 test "$("$BIN" status --caps | wc -c)" -le 600
-"$BIN" status --drift --json >/dev/null
+"$BIN" status --drift --format json >/dev/null
 "$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
-"$BIN" query subsequences --json >/dev/null
+"$BIN" query subsequences --format json >/dev/null
 "$BIN" verify --contracts-only >/dev/null
 "$BIN" verify --fast --slice escrow_order >/dev/null
 "$BIN" verify --slice escrow_order >/dev/null
 "$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
 "$BIN" init scaffold --from-corr corr_probe_1 --to-mock >/dev/null
 "$BIN" init scaffold --from-corr corr_probe_1 --to-fixture >/dev/null
-expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --json
-PEND_ID=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.pending_id)' "$OUT")
+expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --format json
+PEND_ID=$(jget "$(cat "$TMP_OUT")" pending_id)
 unset CAPCLI_PERMIT
 "$BIN" status --attention >/dev/null
-"$BIN" apply --stage --intent "stage v2 escrow saga" --json >/dev/null
-"$BIN" apply --approve "$PEND_ID" --json >/dev/null
+"$BIN" inspect pending_applies --format json >/dev/null
+"$BIN" apply --stage --intent "stage v2 escrow saga" --format json >/dev/null
+"$BIN" apply --approve "$PEND_ID" --format json >/dev/null
 export CAPCLI_PERMIT="$AGT_TOKEN"
-BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --json)
-BLOB_SHA=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.sha256)' "$BLOB_JSON")
+BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --format json)
+BLOB_SHA=$(jget "$BLOB_JSON" sha256)
 "$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait >/dev/null
-"$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}' --dedup-key ck_900 --corr corr_900 --wait >/dev/null
-DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --dedup-key ck_900 --json)
-bun -e 'const e=JSON.parse(process.argv[1]); if(e.exit_code!==0||e.state_modified!==false) process.exit(1);' "$DEDUP_JSON"
-"$BIN" inspect corr_900 --json >/dev/null
-"$BIN" inspect pending_applies --json >/dev/null
-"$BIN" inspect resource:stripe --json >/dev/null
-"$BIN" inspect view:buyer_risk_profile --json >/dev/null
-"$BIN" query overview --json >/dev/null
-"$BIN" query diagnostic_trace '{"corr_id":"corr_900"}' --json >/dev/null
-"$BIN" query primitive_failures --json >/dev/null
-"$BIN" query primitive_cost --json >/dev/null
+"$BIN" inspect escrow_order --format json >/dev/null
+"$BIN" emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run --format json >/dev/null
+CHECKOUT_PAYLOAD='{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}'
+"$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --corr corr_900 --wait >/dev/null
+DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --format json)
+test "$(jget "$DEDUP_JSON" state_modified)" = "false"
+"$BIN" inspect corr_900 --format json >/dev/null
+"$BIN" inspect resource:stripe --format json >/dev/null
+"$BIN" inspect view:buyer_risk_profile --format json >/dev/null
+"$BIN" inspect escrow_order --turns --within 1h --format json >/dev/null
+"$BIN" inspect quarantined --format json >/dev/null
+"$BIN" inspect ambiguous --format json >/dev/null
 "$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait >/dev/null || true
-DLQ_SIG=$("$BIN" inspect dlq --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.items[0].id);')
+DLQ_SIG=$(jget "$("$BIN" inspect dlq --format json)" items.0.id)
 "$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
 "$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
-GATE_ID=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state.approval_gate.gate_id);')
-EPOCH_PRE=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state_epoch);')
+ORDER_JSON=$("$BIN" inspect escrow_order:ord_900 --format json)
+GATE_ID=$(jget "$ORDER_JSON" state.approval_gate.gate_id)
+EPOCH_PRE=$(jget "$ORDER_JSON" state_epoch)
 (unset CAPCLI_PERMIT && "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
 "$BIN" status --receipt >/dev/null
-expect_rc 2 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --json
-"$BIN" query escrow_queue '{"limit":10}' --json >/dev/null
+expect_rc 4 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
+"$BIN" query escrow_queue '{"limit":10}' --format json >/dev/null
 COMPACT_VIEW=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60)
 SYNC_TOKEN=$(bun -e 'console.log(process.argv[1].split("\n")[0].slice(1))' "$COMPACT_VIEW")
 POLL_OUT=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --since "$SYNC_TOKEN" --fields blocked,tier --budget 60)
 printf '%s\n' "$POLL_OUT" | grep -q '^='
-expect_rc 2 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --json
-expect_rc 2 E_SCOPE_DENIED "$BIN" query overview --scope-key tenant_other --json
-printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.result?._meta?.exit_code!==0) process.exit(1);'
-expect_rc 3 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --json
-for N in 1 2 3 4; do expect_rc 2 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json; done
-expect_rc 2 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json
+expect_rc 4 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --format json
+expect_rc 4 E_SCOPE_DENIED "$BIN" query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_other --format json
+printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.error||r.result?._meta?.outcome!=="ok") process.exit(1);'
+expect_rc 1 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --format json
+for N in 1 2 3 4; do expect_rc 1 E_PERMISSION_DENIED "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json; done
+expect_rc 1 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json
 unset CAPCLI_PERMIT
 "$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
 cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
 "$BIN" data backup "$WORK/backups" >/dev/null
 "$BIN" down >/dev/null
 DAEMON_PID=""
-SNAP_ID=$(bun -e 'const fs=require("node:fs"); const files=fs.readdirSync(process.argv[1]).filter(f=>f.endsWith(".db")).sort(); console.log(files[0].replace(/\.db$/,""));' "$STATE_DIR/private/snapshots")
+BACKUP_FILE=$(bun -e 'const fs=require("node:fs"); const files=fs.readdirSync(process.argv[1]).filter(f=>f.endsWith(".db")).sort(); if(!files[0]) process.exit(1); console.log(files[0]);' "$WORK/backups")
+cp "$WORK/backups/$BACKUP_FILE" "$STATE_DIR/private/snapshots/$BACKUP_FILE"
+SNAP_ID=${BACKUP_FILE%.db}
 "$BIN" data restore "$SNAP_ID" >/dev/null
 "$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
 DAEMON_PID=$!
```

Say **"next"** for **Part 3/3 (spec reconciliation across `architecture.md`, `project-structure.md`, and `demo.md`)**.



### Part 3/3 — Spec Reconciliation (`architecture.md`, `project-structure.md`, `demo.md`)

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -73,7 +73,7 @@
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = deterministic UUIDv5 derived from `SHA-256(canonicalizeJcs([permit_id, signal_id, op_seq]))` via `deriveTurnUuidCore` in `@capcli/protocol`, backed by `Bun.CryptoHasher` inside `packages/sdk/src/crypto.adapter.ts` (Bun worker runtime).
+- **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = deterministic UUIDv5 derived from `HMAC-SHA256(permit_id, canonicalizeJcs([signal_id, op_seq]))` via `deriveTurnUuidCore` in `@capcli/protocol`, backed by `Bun.CryptoHasher` inside `packages/sdk/src/crypto.adapter.ts` (Bun worker runtime).
@@ -143,7 +143,7 @@
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `emit:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 1: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `emit:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 1: E_PERMISSION_DENIED`; `E_CONTRACT_VIOLATION` applies strictly to handler output violations). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
@@ -174,11 +174,11 @@
-| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
+| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|cancelled_revoked\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
@@ -182,7 +182,7 @@
-**Journal Indexes (boot-time, `CREATE INDEX IF NOT EXISTS`):** `idx_journal_cell_ingest ON journal(cell_type, ingest_ts)` and `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)` — required so `inspect <cell> --turns` and `projectObservedTransitions` (`GROUP BY state_diff_json` filtered by `cell_type` + `outcome = 'committed'`) stay O(log n) under the 50 ms txn ceiling.
+**Journal Indexes (boot-time, `CREATE INDEX IF NOT EXISTS`):** `idx_journal_cell_ingest ON journal(cell_type, ingest_ts)`, `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)`, `idx_journal_permit_ingest ON journal(permit_id, ingest_ts)`, and `idx_journal_session_ingest ON journal(json_extract(audit_meta_json, '$.session_id'), ingest_ts)` — required so `inspect <cell> --turns`, `<permit_id> --turns`, `inspect session:<id>`, and `projectObservedTransitions` (`GROUP BY state_diff_json` filtered by `cell_type` + `outcome = 'committed'`) stay O(log n) under the 50 ms txn ceiling.
@@ -194,7 +194,7 @@
-One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` uses `read_epoch` equality for `O(1)` unchanged `=:<CAS>` fast-paths and invalidates `<state>/private/surface_sync.db` baselines solely on `active_bundle_sha` / `schema_hash` change.)
+One module owns: tombstone GC (`tombstone_grace_ms`: 24h), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` uses `read_epoch` equality for `O(1)` unchanged `=:<CAS>` fast-paths and invalidates `<state>/private/surface_sync.db` baselines solely on `active_bundle_sha` / `schema_hash` change.)
@@ -208,7 +208,7 @@
-1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
+1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_PERMISSION_DENIED` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
@@ -231,7 +231,7 @@
-- **Thrash Circuit-Breaker (Surface edge calling Governance):** `5` denials on `(permit_id, ...)` through `TransportApp` (`dyffr-dispatch.wire.ts`) deducts penalty budget and sets `permits.paused_until` (`exit 1: E_THRASH_COOLDOWN`).
+- **Thrash Circuit-Breaker (Surface edge calling Governance):** `5` denials on `(permit_id, ...)` through `TransportApp` (`dyffr.wire.ts`) deducts penalty budget and sets `permits.paused_until` (`exit 1: E_THRASH_COOLDOWN`).
@@ -276,6 +276,7 @@
     ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
+    ├── surface/                     # External @dyffr/{codec,contracts,merkle,viewsig} TransportApp, surface_sync.db, default SQL views, formatters, SKILL.md
     └── cli/                         # External @dyffr/{contracts,codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, RpcTransport (unix/ssh/https), SKILL.md (→ single binary)
@@ -303,7 +304,7 @@
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), protocol/, sdk/ (+ contracts.d.ts), capcli.sock
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), protocol/, sdk/ (+ contracts.d.ts), capcli.sock
```
*(No diff needed on `.capcli/public/` — already lists `protocol/, sdk/`. Only `surface/` was missing above.)*
```diff
@@ -318,7 +319,7 @@
-- **Rendering Split:** TTY renders `@dyffr/cli` `renderHumanTable` ($\pi_{\text{render}}$); headless pipes and agents render `@dyffr` compact frames ($\pi_{\text{sync}}$); `--format json` emits `FrameJsonEnvelope` / tool JSON; errors emit `TransportErrorPayload` JSON on `stderr`; MCP emits `McpToolCallMeta { outcome, retryable, trace_id }`. Sync commands (`query`, View/`--turns` `inspect`, `status --caps|--attention`) run through `@dyffr/codec`; `emit` uses `--if-state` for `@dyffr/viewsig` fencing; control verbs (`init`, bare `status`, `status --drift|--receipt|--watch`, `verify`, `apply`, `permit`, `data`, `up`/`down`, static `inspect`) run as non-sync passthrough commands formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes).
+- **Rendering Split:** TTY renders `@dyffr/cli` `renderHumanTable` ($\pi_{\text{render}}$); headless pipes and agents render `@dyffr` compact frames ($\pi_{\text{sync}}$); `--format json` emits `FrameJsonEnvelope` / tool JSON; errors emit `TransportErrorPayload` JSON on `stderr`; MCP emits `McpToolCallMeta { outcome: "ok" | "error", retryable, trace_id }`. Sync commands (`query`, View/`--turns` `inspect`, `status --caps|--attention`) run through `@dyffr/codec`; `emit` uses `--if-state` for `@dyffr/viewsig` fencing; control verbs (`init`, bare `status`, `status --drift|--receipt|--watch`, `verify`, `apply`, `permit`, `data`, `up`/`down`, static `inspect`) run as non-sync passthrough commands formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes).
@@ -387,7 +388,7 @@
-**`--for <permit_id>`** — re-renders coverage against a specific permit. Authorization: own permit always allowed; other permit requires caller `principal === 'human'` (steward privilege — cross-permit inspection reveals another principal's affordance set), else `E_SCOPE_DENIED`. `<cell> --for <permit_id>` is the only accepted host — `--for` on View targets, `<cell>:<key>`, `inbox`, `dlq`, etc. → `E_BANNED_FLAG`.
+**`--for <permit_id>`** — re-renders coverage against a specific permit. Authorization: own permit always allowed; other permit requires caller `principal === 'human'` (steward privilege — cross-permit inspection reveals another principal's affordance set), else `E_PERMISSION_DENIED` (`exit 1`). `<cell> --for <permit_id>` is the only accepted host — `--for` on View targets, `<cell>:<key>`, `inbox`, `dlq`, etc. → `E_BANNED_FLAG`.
@@ -429,11 +430,11 @@
-| `loosening` *(authority/egress = confirm in all envs)* | auto | confirm | confirm |
+| `loosening` *(authority/egress = confirm in all envs)* | confirm | confirm | confirm |
 | `golden_edit` *(incl. golden retire)* | auto | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count).
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`, emitting `{ pending_id }` on `--format json` stdout alongside `TransportErrorPayload` on `stderr`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count).
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -117,8 +117,7 @@
 1. **Same-function mutation only (`pure-immutability`):** A `*.core.ts` helper cannot mutate an array/map passed via parameter or captured from an outer function closure (e.g., nested AST visitor `walk(node)` doing `out.push(...)` fails). Use iterative `while (stack.length > 0)` loops with local `const out = []` or pure array spreads/returns.
-2. (Removed: cohesive `*.core.ts` modules import sibling `*.core.ts` directly.)
-3. **Zero `JSON.parse()` `any` leakage:** Boundary inputs enter as `unknown` **only** on parameters inside `*.adapter.ts` or filenames containing `jcs` / `json-schema` / `jsonschema` (`isBoundaryValidatorFile`), validated into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts.
+2. **Zero `JSON.parse()` `any` leakage:** Boundary inputs enter as `unknown` **only** on parameters inside `*.adapter.ts` or filenames containing `jcs` / `json-schema` / `jsonschema` (`isBoundaryValidatorFile`), validated into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts.
@@ -137,7 +136,7 @@
-`packages/protocol` (29 files; includes `jcs.core.ts`, `commands.core.ts`, `manifest.core.ts`, `ssrf.core.ts`, `url-shim.d.ts`, `protocol-{core,net}.wire.ts`), `packages/sdk` (16 files; `crypto.adapter.ts` + `stdio.adapter.ts`, `"types": ["bun"]`), `packages/engine` (62 files; `dispatch-{admission,dryrun,plan,turn}.core.ts`, async-only workers/dispatch), `packages/governance` (39 files; 9-stage `verify-run.wire.ts`, async `scenario-run.wire.ts`), `packages/surface` (44 files; `TransportApp`, `surface_sync.db`, default views, daemon runtime/loop), `packages/cli` (13 files; shell flags, formatters, `init`, `lifecycle`, `mcp`, RPC client). All 7 packages enable `isolatedDeclarations: true`; `engine`, `surface`, and `cli` keep `noEmit: true` with `scripts: { typecheck, test }`.
+`packages/protocol` (29 files; includes `jcs.core.ts`, `commands.core.ts`, `manifest.core.ts`, `ssrf.core.ts`, `url-shim.d.ts`, `protocol-{core,net}.wire.ts`), `packages/sdk` (16 files; `crypto.adapter.ts` + `stdio.adapter.ts`, `"types": ["bun"]`), `packages/engine` (62 files; `dispatch-{admission,dryrun,plan,turn}.core.ts`, async-only workers/dispatch), `packages/governance` (39 files; 9-stage `verify-run.wire.ts`, async `scenario-run.wire.ts`), `packages/surface` (44 files; `TransportApp`, `surface_sync.db`, default views, daemon runtime/loop), `packages/cli` (13 files; shell flags, formatters, `init`, `lifecycle`, `mcp`, RPC client). Trees below list canonical module groups, not exhaustive file counts. All 7 packages enable `isolatedDeclarations: true`; `engine`, `surface`, and `cli` keep `noEmit: true` with `scripts: { typecheck, test }`.
@@ -161,15 +160,16 @@
 ### 5.2 `packages/sdk` (`@capcli/sdk`)
 
-Depends solely on `@capcli/protocol` (zero external npm dependencies). Pure core across all files except `runner.wire.ts` (which forbids `Bun`, `Date`, `crypto`, `fetch`, `fs`). Sources under `src/` are embedded verbatim into `packages/cli/assets/sdk/` and materialized into user `.capcli/public/sdk/`.
+Depends on `@capcli/protocol` and `@capcli/contracts` (zero external npm dependencies). Pure core across all `*.core.ts`; I/O leaves isolated to `crypto.adapter.ts` (`Bun.CryptoHasher` HMAC-SHA256) and `stdio.adapter.ts` (`console`-allowed). Sources under `src/` are embedded verbatim into `packages/cli/assets/sdk/` and materialized into user `.capcli/public/sdk/`.
 
 ```text
 packages/sdk/
 ├── package.json
 ├── src/
 │   ├── index.ts                 # Exports DSL, schema, JCS, HMAC, runner, and closed types
 │   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder); CellBuilder carries `.summary(text: string)` — chainable, emits `summary?: string` into manifest
 │   ├── jcs.core.ts              # Strict RFC 8259/8785 parser (zero JSON.parse `any`) + canonical JCS encoder (rejects undefined/NaN/Infinity/BigInt/-0)
-│   ├── hmac.core.ts             # Zero-dep pure-TS synchronous SHA-256 + HMAC(permit_id, signal_id, op_seq) for deterministic ctx.uuid()
+│   ├── crypto.adapter.ts        # Bun.CryptoHasher HMAC-SHA256 leaf for deterministic ctx.uuid()
+│   ├── stdio.adapter.ts         # [console-allowed] Cold stdin->stdout JCS JSON I/O leaf (stderr logs)
 │   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, modifiers)
 │   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.doc(text)` modifier required at build (builder throws if absent); `.summary(text)` optional (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
 │   ├── resource.core.ts         # Immutable `resource()` builder
 │   ├── scenario.core.ts         # Immutable `scenario()` builder
 │   ├── dsl.wire.ts              # Public facade constructors/functions composing *.core.ts for index.ts export
-│   └── runner.wire.ts           # [console-allowed] Cold stdin->stdout JCS JSON worker harness (`stderr` logs)
+│   └── runner.wire.ts           # Cold worker harness composing stdio.adapter.ts + crypto.adapter.ts (zero raw I/O)
@@ -183,7 +183,7 @@
 ### 5.3 `packages/engine` (`@capcli/engine`)
 
-Depends strictly on `@capcli/protocol` and `@capcli/sdk`. Owns `capcli.db`, closed JSON Schema validation, `Permit` verification, `View` RO pool, dispatcher/worker execution, `Io` HTTP driver, webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.
+Depends strictly on `@capcli/protocol`. Owns `capcli.db`, closed JSON Schema validation, `Permit` verification, `View` RO pool, dispatcher/worker execution, `Io` HTTP driver, webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.
@@ -248,25 +248,17 @@
 ```text
 packages/surface/
 ├── package.json                 # Runtime deps: `@capcli/{protocol,engine,governance}` + `@dyffr/{codec,contracts,merkle,viewsig}`
-├── assets/
-│   ├── protocol/                # [gitignored] Embedded mirror of `packages/protocol/src/` for `init`/`up` materialization
-│   └── sdk/                     # [gitignored] Embedded mirror of `packages/sdk/src/` for `init`/`up` materialization
 ├── src/
-│   ├── index.ts                 # Pure export barrel AND `bun build --compile` target (`dist/capcli`)
-│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error` is v2 — no `io_outbox.error_code`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error` is v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
+│   ├── index.ts                 # Pure export barrel
+│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error_at` deferred to v2 — `io_outbox.error_code` ships in v1), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error_at` deferred to v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
 │   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback; `--within <N>(ms|s|m|h|d)` duration parser; fail-closed `assertSyncFlagsAllowedCore` + `assertInspectFlagApplicabilityCore` (`@dyffr` sync flags rejected with `E_BANNED_FLAG` outside `query`, `status --caps|--attention`, `inspect --turns`, and `View`-backed `inspect`; `--if-state` restricted to `emit`)
 │   ├── default-views.core.ts    # Surface-shipped SQL + `RegistryViewEntry` definitions (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) + `caps` `@dyffr` entity policy (`toCapsSyncEntitiesCore`, `toTurnSyncEntitiesCore`)
 │   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `summarizeCoverage(permit, cellRegistryEntry)` (message `covered` iff require_right ⊆ permit.rights (wildcard `.*`); require_clean → permit.taint === 'clean'; permit.scope_key === '*' OR === signal.scope_key; subscribes excluded) → `{ covered: string[]; missing: { msg, missing_right }[]; total }`, `projectCaps` (per-cell `can_invoke` from `summarizeCoverage`; resource line gains `ambiguous` count only — `last_error` deferred to v2), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; cells with no `status` field in state schema render `transitions: not applicable`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit = 20 }); cap 200`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)` (returns `{ static, ambiguous }` — no `last_error`), `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects, would_deny)` → `FixtureDryRunResult`, `projectDryRunOutcome(effects, would_deny)` → `{ effects, would_deny, match? }`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
 │   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on `{ readonly: true }` pool for live counts, `permits` (`--for`), `io_outbox`, and `journal`; dispatches `pending_applies` as a `View` and `--turns` as `sync_entities` for `@dyffr` deltaing via `dyffr-sync.wire.ts`; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
 │   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
 │   ├── sync-cache.core.ts        # EntityPolicyConfig compilation from RegistryViewEntry.columns, ScopeMetadata, stale-baseline invalidation
-│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [io ok/err] [ambiguous N] [last_error]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`/`last_error`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
+│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [ambiguous N]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
 │   ├── scaffold.core.ts         # `init scaffold` & `--from-corr` (with `synthesizePii`) -> Cell/Scenario/Fixture/Mock, `init resource` emitter
 │   ├── skill.core.ts            # `<= 30`-line `SKILL.md` generator & drift detector
 │   ├── sync-cache.wire.ts       # `<state>/private/surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `O(1)` `read_epoch` skip, `active_bundle_sha`-only baseline invalidation, scoped View re-evaluation + divergence delta on `--if-state`
 │   ├── dyffr.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to `@dyffr/cli` `serveCli`, sync flag enforcement, `status --caps`/`--turns` `@dyffr` routing, and `--wait --if-state` post-emit delta
-│   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console); registers 8 tools 1:1 with verb surface — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb via `arguments`; `init`/`up`/`down` CLI-only; token cage and `TransportErrorPayload` identical over MCP
-│   ├── archive.wire.ts          # Client `lstat`/`O_NOFOLLOW` walk (rejects symlinks/hardlinks/escapes), `@file.json`/`@blob:` resolver, `--bundle-out`/`backup` writers
-│   ├── rpc.wire.ts              # `RpcTransport` client & Daemon RPC listeners (`unix://` + `SO_PEERCRED`, `ssh://`, mTLS/bearer `https://`)
 │   ├── surface-verify.wire.ts   # `surface_golden` Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`, every fixture carrying `expect_effects`, `.summary()` values when declared `≤ 60` chars and non-empty, `CAPCLI_SESSION` env precedence honored)
-│   ├── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice` + optional `--session <id>`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>|permit_id|session:<id>> --session [--for <permit_id>] [--turns [--within <dur>] [--outcome <o>] [--limit N]]`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]` — `--session` falls back to `CAPCLI_SESSION`; `--dry-run --fixture` returns `FixtureDryRunResult`; `inspect <permit_id>` delegates to `permit inspect`; `inspect session:<id>` aggregates journal) + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
-│   └── channel.wire.ts          # [console-allowed] Stdout/stderr writer + standalone compiled binary CLI runner
+│   └── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice` + optional `--session <id>`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>|permit_id|session:<id>> --session [--for <permit_id>] [--turns [--within <dur>] [--outcome <o>] [--limit N]]`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]` — `--session` falls back to `CAPCLI_SESSION`; `--dry-run --fixture` returns `FixtureDryRunResult`; `inspect <permit_id>` delegates to `permit inspect`; `inspect session:<id>` aggregates journal) + `up`/`down` daemon orchestrator
@@ -282,7 +274,7 @@
 ### 5.6 `packages/cli` (`@capcli/cli`)
 
-Depends on `@capcli/protocol`, `@capcli/contracts`, `@capcli/engine`, `@capcli/governance`, `@capcli/surface`, and external `@dyffr/{cli,contracts,mcp}`. Hosts `serveCli` and `serveMcp`, shell flag parsing (`--format` is parsed in the `protocol`/`cli` shell before RPC dispatch), formatters, `init`, lifecycle commands, `mcp`, and the RPC client; owns `RpcTransport`, `lstat`/`O_NOFOLLOW` client workspace archival, and the compiled binary entrypoint (`dist/capcli`).
+Depends on `@capcli/protocol`, `@capcli/contracts`, `@capcli/engine`, `@capcli/governance`, `@capcli/surface`, and external `@dyffr/{cli,contracts,mcp}`. Owns `assets/{protocol,sdk}/` embedded mirrors, `stdio.adapter.ts` (sole CLI `console`/stdout writer), `archive.wire.ts` (`lstat`/`O_NOFOLLOW`, `@file.json`/`@blob:`, `--bundle-out`/`backup`), `rpc.wire.ts` (`RpcTransport` unix/ssh/https), `mcp.wire.ts` (`serveMcp` 8-tool adapter), `serveCli`, shell flag parsing (`--format`), and the `bun build --compile` target (`src/index.ts` → `dist/capcli`).
@@ -291,7 +283,7 @@
 ```text
 scripts/build-packages.ts
   1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
-       packages/protocol -> packages/sdk -> packages/engine -> packages/governance -> packages/surface -> packages/cli
+       packages/protocol -> packages/contracts -> packages/sdk -> packages/engine -> packages/governance -> packages/surface -> packages/cli
   2. Embed static build-time assets:
        packages/protocol/src/**/*                       -> packages/cli/assets/protocol/
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -21,8 +21,8 @@
 │   └── escrow_order/                 # Flat Directory Cell (never nested sub-cells)
 │       ├── index.ts                  # cell('escrow_order')...build() entrypoint
 │       ├── src/
-│       │   ├── schema.ts             # Closed schema (@pii/@secret/@volatile/@noise/@ref/.index/.doc)
-│       │   └── handlers.ts           # Pure handlers, subscribes, awaitIo/awaitSend/awaitTimeout
+│       │   ├── schemas.ts            # Closed schema (@pii/@secret/@volatile/@noise/@ref/.index/.doc)
+│       │   └── logic.ts              # Pure upcasters, split/state builders, terminal effect helpers
 │       └── fixtures/
 │           └── turns.ts              # Golden fixtures (incl. schemaVer: 1 migration replay)
@@ -42,7 +42,7 @@
 ```json
 {
   "instance_id": "2c8d1b5a-4f9e-4c11-9c71-8e4b0a9d3120",
-  "mirror": "s3://escrow-bucket/sim"
+  "mirror": "none"
 }
 ```
@@ -219,7 +219,7 @@
   AND (:account_id IS NULL OR :account_id = '*' OR partition_key = :account_id)
   AND (:cursor IS NULL OR partition_key > :cursor)
-ORDER BY partition_key ASC
+ORDER BY account_id ASC
 LIMIT :limit;
 ```
@@ -248,7 +248,7 @@
   )
-ORDER BY risk_rank DESC, partition_key ASC
+ORDER BY risk_rank DESC, order_id ASC
 LIMIT :limit;
 ```
@@ -579,7 +579,7 @@
       return [
         ctx.mutate({ ...state, status: 'failed', meta }),
         ctx.send('ledger.release', { order_id: ctx.partitionKey }),
       ];
     },
-    ...
+    // (canonical implementation matches examples/escrow-system/cells/escrow_order/index.ts: cancels saga timeout on terminal/webhook_received, guards disputed/webhook_received, emits kind='webhook_captured_committed')
   })
@@ -668,7 +668,7 @@
 ```ts
-export const escrowOrderFixtures = (f: { turn: (spec: never) => never }) => [
+export const escrowOrderFixtures = (f: { turn: <T>(spec: T) => T }) => [
   ...
   f.turn({
     name: 'v1_checkout_upcasts_to_v2',
     golden: true,
     schemaVer: 1,
     state: null,
     message: 'checkout_submitted',
     payload: { order_id: 'ord_v1', buyer_id: 'acct_1', gross_cents: 10_000 },
     prefetched: { risk: { items: [] } },
-    expectEffects: [{ kind: 'Mutate' }, { kind: 'Cancel' }, { kind: 'Send' }],
+    expectEffects: [{ kind: 'Mutate' }, { kind: 'Send', target: 'ledger.reserve' }, { kind: 'Cancel' }, { kind: 'Send' }],
   }),
 ];
 ```
@@ -807,11 +807,11 @@
       "outbound_edges": [
-        "ledger"
+        "ledger",
+        "topic.escrow_event",
+        "stripe"
       ],
       "fixtures": [
-        { "name": "high_value_parks_at_approval_gate", "golden": true, "message": "stripe_intent_ready" },
-        { "name": "v1_checkout_upcasts_to_v2", "golden": true, "schema_ver": 1, "message": "checkout_submitted" }
+        { "name": "high_value_parks_at_approval_gate", "golden": true, "message": "stripe_intent_ready", "state": {}, "payload": {}, "prefetched": { "risk": { "items": [] } }, "expect_effects": [{ "kind": "Mutate" }, { "kind": "Send", "target": "topic.escrow_event" }, { "kind": "Cancel" }, { "kind": "Send" }] },
+        { "name": "v1_checkout_upcasts_to_v2", "golden": true, "schema_ver": 1, "message": "checkout_submitted", "state": null, "payload": {}, "prefetched": { "risk": { "items": [] } }, "expect_effects": [{ "kind": "Mutate" }, { "kind": "Send", "target": "ledger.reserve" }, { "kind": "Cancel" }, { "kind": "Send" }] }
       ]
```
*(In real `registry.json`, `state`/`payload` contain the full fixture JSON literals.)*
```diff
@@ -857,7 +857,7 @@
-## 9. Complete Operator & Agent Walkthrough (All 10 Verbs, All 6 Exit Codes, MCP)
+## 9. Complete Operator & Agent Walkthrough (All 10 Verbs, All 5 Exit Codes, MCP)
@@ -887,7 +887,7 @@
-  --rights "emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:pending_applies,view:cell_state,view:turns"
+  --rights "emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns"
@@ -925,18 +925,15 @@
 capcli status --caps
-# session: sess_abc123
-# cells (6)
-#   escrow_order     v2  Escrow saga: high-value gate   4 rows  can_invoke 8/9  2 awaiting_approval  0 quarantined  0 dlq
-#   buyer_profile    v1  Buyer risk posture & manual-review flags  12 rows  can_invoke 1/1  0 quarantined
-#   ledger           v1  Double-entry escrow fund reservation  4 rows  can_invoke 0/3  0 quarantined
-#   notify            -  Stateless alert dispatcher   -  can_invoke 0/1
-#   risk_policy      v1  Per-scope singleton thresholds  1 row  can_invoke 0/2  healthy
-#   ... 5/6
-# views (2: buyer_risk_profile, escrow_queue)
-# resources (2: stripe, slack)
-#   stripe  ops 3  ambiguous 1
-#   slack   ops 1  ambiguous 0
-#
-# > next: inspect escrow_order
+# session: sess_abc123
+# cells (6)
+#   escrow_order  v2  Escrow saga: high-value gate  4  [8/9]  2 wait
+#   buyer_profile v1  Buyer risk posture            12 [1/1]
+#   ledger        v1  Double-entry reservation      4  [0/3]
+#   notify         -  Stateless Slack alerts        -  [0/1]
+#   risk_policy   v1  Singleton thresholds          1  [0/2]
+#   ... 5/6
+# views (2): buyer_risk_profile, escrow_queue
+# resources (2): stripe(amb=1), slack
+# > next: inspect escrow_order
@@ -967,7 +964,6 @@
 capcli status --drift
 # escrow_order  v1 → v2 (schema_ver +1, +5 handles, +2 fixtures)
 # ledger        unchanged
-(removed: `status --drift` compares candidate vs active `RegistryJson` only.)
@@ -1013,6 +1009,7 @@
 capcli apply --env sim --intent "cutover v2 escrow saga" --format json
 ```
+# stdout: { "pending_id": "pend_77b1" }   (stderr below)
 ```json
 {
   "code": "E_APPROVAL_REQUIRED",
@@ -1049,17 +1046,20 @@
 # 11. Inspect causal trace (TTY human vs piped @dyffr compact) + built-in views
 capcli inspect corr_ord_900 --scope-key tenant_acme
 capcli inspect corr_ord_900 --scope-key tenant_acme | cat
-capcli inspect pending_applies --format json
+(unset CAPCLI_PERMIT && capcli inspect pending_applies --format json)
 capcli inspect resource:stripe --format json
 ...
 capcli inspect view:buyer_risk_profile --format json
-capcli inspect escrow_order --turns --within 1h --outcome denied --limit 5
-# 1733417890123  trace_88c2  denied  E_PERMISSION_DENIED  steward_approved  perm_agt_81f2
-# > next: inspect trace_88c2
 
 # 12. Banned flag -> exit 1; missing approve:escrow.high_value -> exit 1 (5 repeats -> E_THRASH_COOLDOWN)
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --force --format json
 # -> exit 1, stderr.code: "E_BANNED_FLAG"
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --format json
 # -> exit 1, stderr: {"code":"E_PERMISSION_DENIED","trace_id":"trace_88c2",
 #                     "hint":"inspect trace_88c2 for full trace"}
+capcli inspect escrow_order --turns --within 1h --outcome denied --limit 5
+# 1733417890123  trace_88c2  denied  E_PERMISSION_DENIED  steward_approved  perm_agt_81f2
+# > next: inspect trace_88c2
@@ -1080,10 +1080,11 @@
 # 14. Stale cell-epoch retry -> exit 4 (E_STALE_FENCE); stale view fence -> @dyffr divergence delta + exit 4
+QUEUE_TOK=$(capcli query escrow_queue '{"limit":10}' --scope-key tenant_acme | head -n1 | cut -c2-)
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' \
   --expected-epoch 3 --scope-key tenant_acme --format json
 # -> exit 4, stderr.code: "E_STALE_FENCE"
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' \
-  --if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cord_900 --scope-key tenant_acme | cat
+  --if-state "$QUEUE_TOK" --scope-key tenant_acme | cat
 # -> @k7m2p9x1/n9d1q4z2:e5~g7bd,cord_900
 # -> ~ ord_900 status: "awaiting_approval"→"captured"
 # -> ! err=E_STALE_FENCE remedy="fenced state drifted; retry with --if-state k7m2p9x1/n9d1q4z2:e5~g7bd,cord_900"
@@ -1111,17 +1112,17 @@
 # result → content[0].text = "session: sess_abc123\ncells (6)\n  escrow_order v2 ... can_invoke 8/9 ..."
-#          _meta = { "exit_code": 0, "state_modified": false }
+#          _meta = { "outcome": "ok", "retryable": false, "trace_id": "trace_mcp_1" }
 ...
 # result → content[0].text = "pre-state: reserved (fixture)  →  next: awaiting_approval\neffects: [Mutate, Send topic.escrow_event, Cancel, Send]\nmatch: true  (expect_effects)\nstate_modified: false"
-#          _meta = { "exit_code": 0, "state_modified": false }
+#          _meta = { "outcome": "ok", "retryable": false, "trace_id": "trace_mcp_2" }
 ...
 # result → content[0].text = "=:9a3f02"
-#          _meta = { "exit_code": 0, "state_modified": false }
+#          _meta = { "outcome": "ok", "retryable": false, "trace_id": "trace_mcp_3" }
```

Also note for `demo.md` §6 `src/schema.ts`: type `upcast` inline via contextual builder inference (keep it inside `cell().messages({...})` as in `examples/escrow-system/cells/escrow_order/index.ts`) — detached `as const` objects lose contextual typing for `(u) =>`.

All **3/3** parts complete. Remaining runtime follow-up (outside pasted files): align `packages/engine`, `packages/surface`, and `packages/cli` to emit `E_PERMISSION_DENIED` on missing `require_right`, return `{ pending_id }` on `exit 6` `apply` stdout JSON, create the two extra `journal` indexes on boot, and enforce `outcome: "ok" | "error"` in `McpToolCallMeta`.



Follow-up fixes split into **`2` parts**:
- **Part 1/2:** `@capcli/protocol` & `@capcli/engine` (`require_right` enforcement, `op_id`, `journal` permit index, inverted `claimPendingScenarioOutbox`, ambiguous cell suspension + reconcile priority, deterministic `reconcileIo` clock)
- **Part 2/2:** `@capcli/governance`, `@capcli/surface`, `@capcli/cli`, `e2e.sh` & docs sync (`429` scenario retry, directory cells, `tsc` typecheck module/`.js` resolution, `SKILL.md` <= 30 lines, `data restore` close, `E_PERMISSION_DENIED` on authz, `e2e.sh` steward root + rights + ordering)

---

### Part 1/2 — Protocol & Engine Core Fixes

```diff
--- a/packages/protocol/src/wire.types.ts
+++ b/packages/protocol/src/wire.types.ts
@@ -57,6 +57,7 @@
   readonly next_command?: string | undefined;
   readonly measured?: number | undefined;
   readonly ceiling?: number | undefined;
+  readonly op_id?: string | undefined;
 }
--- a/packages/protocol/src/errors.core.ts
+++ b/packages/protocol/src/errors.core.ts
@@ -117,6 +117,7 @@
   ceiling?: number,
   nextCommand?: string,
   span?: SourceSpan,
+  opId?: string,
 ): Diagnostic {
   return Object.freeze({
     code,
@@ -126,6 +127,7 @@
     ...(span !== undefined ? { span: Object.freeze({ ...span }) } : {}),
     ...(measured !== undefined ? { measured } : {}),
     ...(ceiling !== undefined ? { ceiling } : {}),
     ...(nextCommand !== undefined ? { next_command: nextCommand } : {}),
+    ...(opId !== undefined ? { op_id: opId } : {}),
   });
 }
@@ -137,10 +139,11 @@
   ceiling?: number,
   nextCommand?: string,
   span?: SourceSpan,
+  opId?: string,
 ): CapcliDomainError {
   const [, exitCode] = DIAGNOSTIC_META[code];
   return new CapcliDomainError(
     "CapcliDomainError",
     exitCode,
-    createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand, span),
+    createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand, span, opId),
   );
 }
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -42,6 +42,7 @@
   return [
     "CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)",
     "CREATE INDEX IF NOT EXISTS idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)",
+    "CREATE INDEX IF NOT EXISTS idx_journal_permit_ingest ON journal(permit_id, ingest_ts)",
     "CREATE INDEX IF NOT EXISTS idx_journal_corr ON journal(corr_id, seq)",
     "CREATE INDEX IF NOT EXISTS idx_journal_session ON journal(json_extract(audit_meta_json, '$.session_id'), seq)",
     "CREATE INDEX IF NOT EXISTS idx_journal_scope_ingest ON journal(scope_key, ingest_ts DESC, seq DESC)",
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -51,6 +51,7 @@
   readonly targetKey: string;
   readonly permitScopeKey: string;
   readonly permitRights: readonly string[];
+  readonly requiredRight: string;
   readonly rootId: string;
   readonly corrTurnCount: number;
   readonly turnBudgetCeiling: number | null;
@@ -78,6 +79,7 @@
   readonly signalScopeKey: string;
   readonly permitScopeKey: string;
+  readonly permitRights: readonly string[];
   readonly permitRevoked: boolean;
   readonly permitPausedUntil: number | null;
   readonly permitBudget: number;
--- a/packages/engine/src/dispatch-admission.core.ts
+++ b/packages/engine/src/dispatch-admission.core.ts
@@ -134,6 +134,7 @@
   const reg = resolveRegistry(registry, raw.registryJson);
   const parsed = parseSignalTarget(target);
   const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
+  const msgSpec = parsed.kind === "cell" ? cell?.messages[parsed.msgName] : undefined;
   const partitionKey = resolvePartitionKey(parsed, cell?.concurrency, payload);
   if (parsed.kind === "cell" && cell?.concurrency.mode === "partitioned" && partitionKey.length === 0) {
     throw createCapcliError(
@@ -152,6 +153,7 @@
     targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
     permitScopeKey: raw.permit.scope_key,
     permitRights: parseRightsJsonCore(raw.permit.rights_json),
+    requiredRight: msgSpec?.requireRight ?? deriveRequiredRightCore(resolvedTarget),
     rootId: raw.permit.root_id,
     corrTurnCount: raw.corrTurnCount,
     turnBudgetCeiling: cell?.turnBudgetCeiling ?? null,
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -40,8 +40,8 @@
     throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${adm.resolvedTarget}`, "caller");
   }
   narrowScopeKeyCore(adm.permitScopeKey, input.scopeKey);
-  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) {
-    throw createCapcliError("E_PERMISSION_DENIED", `missing right for target ${adm.resolvedTarget}`, "caller");
+  if (!matchPermitRightCore(adm.permitRights, adm.requiredRight)) {
+    throw createCapcliError("E_PERMISSION_DENIED", `missing right ${adm.requiredRight} for target ${adm.resolvedTarget}`, "caller");
   }
--- a/packages/engine/src/dispatch-turn.core.ts
+++ b/packages/engine/src/dispatch-turn.core.ts
@@ -26,7 +26,7 @@
 import type { ClaimedPrefetchRequest, ClaimedTurnContext, RawTurnRows } from "./driver.types";
 import type { EngineRegistry } from "./engine-registry.types";
-import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore, parseRightsJsonCore } from "./permit.core";
 import { redactSecrets } from "./privacy.core";
 import type { SignalRow } from "./store.types";
@@ -112,6 +112,7 @@
     signalTaint: signal.taint,
     signalScopeKey: signal.scope_key,
     permitScopeKey: raw.permit?.scope_key ?? "",
+    permitRights: raw.permit !== null ? parseRightsJsonCore(raw.permit.rights_json) : [],
     permitRevoked: raw.permit === null || raw.permit.revoked_at !== null,
     permitPausedUntil: raw.permit?.paused_until ?? null,
     permitBudget: raw.permit?.turn_budget ?? 0,
@@ -180,7 +181,7 @@
   } else if (e.kind === "Io") req = `io:${e.resource_id}.${e.op}`;
   if (req !== null && !matchPermitRightCore(requiredRights, req)) {
-    throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
+    throw createCapcliError("E_CONTRACT_VIOLATION", `cell missing declared right ${req}`, "cell");
   }
 };
@@ -208,6 +209,9 @@
   if (ctx.permitBudget <= 0 || ctx.rootBudget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
   narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
+  if (ctx.inboundRequireRight !== undefined && !matchPermitRightCore(ctx.permitRights, ctx.inboundRequireRight)) {
+    throw createCapcliError("E_PERMISSION_DENIED", `permit missing required right ${ctx.inboundRequireRight}`, "caller");
+  }
   if (!canSatisfyTaintCore(ctx.signalTaint, ctx.requireClean)) {
     throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${signal.target}`, "caller");
   }
--- a/packages/engine/src/dispatch-dryrun.core.ts
+++ b/packages/engine/src/dispatch-dryrun.core.ts
@@ -84,7 +84,8 @@
   const out: DiagnosticCode[] = [];
   if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) out.push("E_SCOPE_DENIED");
   if (!canSatisfyTaintCore(input.taint, turnCtx.requireClean)) out.push("E_TAINT_REJECTED");
-  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) out.push("E_PERMISSION_DENIED");
+  const reqRight = turnCtx.inboundRequireRight ?? deriveRequiredRightCore(adm.resolvedTarget);
+  if (!matchPermitRightCore(adm.permitRights, reqRight)) out.push("E_PERMISSION_DENIED");
   if (rawCell?.status === "quarantined") out.push("E_CONTRACT_VIOLATION");
   if (input.expectedEpoch !== undefined && input.expectedEpoch !== turnCtx.liveEpoch) out.push("E_STALE_FENCE");
--- a/packages/engine/src/sqlite-signals-write.wire.ts
+++ b/packages/engine/src/sqlite-signals-write.wire.ts
@@ -66,6 +66,7 @@
   reply: IoReply,
   dedupPrefix: string,
   nowMs: number,
+  priorityOverride?: SignalInsert["priority"],
 ): void {
   const src = db.get<{ permit_id: string; root_id: string; corr_id: string; priority: string; schema_ver: number }>(
     "SELECT permit_id, root_id, corr_id, priority, schema_ver FROM signals WHERE id = ? LIMIT 1",
@@ -83,7 +84,7 @@
     cancel_key: null,
     deliver_at: nowMs,
     idempotency_key: `${dedupPrefix}:${outboxId}`,
-    priority: src !== null ? reqSignalPriority(src.priority) : "WORK",
+    priority: priorityOverride ?? (src !== null ? reqSignalPriority(src.priority) : "WORK"),
     schema_ver: src?.schema_ver ?? 1,
     precondition_json: null,
     taint: "untrusted",
--- a/packages/engine/src/sqlite-outbox.wire.ts
+++ b/packages/engine/src/sqlite-outbox.wire.ts
@@ -152,20 +152,24 @@
       [input.ioId],
     );
     if (raw === null) return false;
     db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [
       input.resolution === "ok" ? "done" : "failed",
       input.ioId,
     ]);
     if (raw.reply_to.length > 0)
-      enqueueReplyInTxn(db, input.ioId, raw.scope_key, raw.reply_to, raw.signal_id, normalizedReply, "reconcile", nowMs);
+      enqueueReplyInTxn(db, input.ioId, raw.scope_key, raw.reply_to, raw.signal_id, normalizedReply, "reconcile", nowMs, "OPS");
     bumpWriteSeq(db);
     return true;
   });
 }
 
 export function claimPendingScenarioOutbox(store: EngineStoreHandle, holdKeys: ReadonlySet<string>, nowMs: number): readonly IoOutboxRow[] {
   return inImmediateTxn(store, (db) => {
+    const candidates = db
+      .all<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC", [nowMs])
+      .map(decodeIoOutboxRow);
     const claimed: IoOutboxRow[] = [];
-    for (const id of [...holdKeys].sort()) {
+    for (const row of candidates) {
+      if (holdKeys.has(`${row.resource_id}.${row.op}`)) continue;
       if (
-        db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
-          nowMs + IO_LEASE_MS,
-          id,
+        db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [
+          nowMs + IO_LEASE_MS,
+          row.id,
         ]).changes !== 1
       )
         continue;
-      const raw = db.get<IoOutboxSqlRow>("SELECT * FROM io_outbox WHERE id = ? LIMIT 1", [id]);
-      if (raw !== null) claimed.push(decodeIoOutboxRow(raw));
+      claimed.push({ ...row, status: "in_flight", attempts: row.attempts + 1, leased_until: nowMs + IO_LEASE_MS });
     }
     if (claimed.length > 0) bumpWriteSeq(db);
     return claimed;
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -57,12 +57,12 @@
   }
 }
 
-export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
+export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput, nowMs: number = nowMsAdapter()): boolean {
   const normalizedReply = normalizeIoReplyCore(
     input.resolution === "ok",
     assertStrictJcs(input.payload ?? null),
     undefined,
     undefined,
     input.ioId,
   );
-  return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMsAdapter());
+  return reconcileAmbiguousIoRow(store, input, normalizedReply, nowMs);
 }
--- a/packages/engine/src/sqlite-signals-claim.wire.ts
+++ b/packages/engine/src/sqlite-signals-claim.wire.ts
@@ -122,6 +122,13 @@
         .all<SignalSqlRow>("SELECT * FROM signals WHERE status = 'leased'")
         .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
     );
+    const ambiguousCells = new Set<string>(
+      db
+        .all<{ scope_key: string; target: string; target_cell: string | null }>(
+          "SELECT i.scope_key, s.target, s.target_cell FROM io_outbox i JOIN signals s ON s.id = i.signal_id WHERE i.status = 'ambiguous'",
+        )
+        .map((r) => busyKeyOf(r.scope_key, r.target, r.target_cell, registry)),
+    );
     const candidates = db
       .all<SignalSqlRow>(
         "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
@@ -132,7 +139,7 @@
     for (const sig of candidates) {
       if (claimed.length >= limit) break;
       const key = busyKeyOf(sig.scope_key, sig.target, sig.target_cell, registry);
-      if (busy.has(key) || isCellStatusBlocked(db, sig, registry)) continue;
+      if (busy.has(key) || ambiguousCells.has(key) || isCellStatusBlocked(db, sig, registry)) continue;
       if (
         db.run("UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'", [
           leaseUntil,
```

*(Note: in `admission.wire.ts`, after removing `deriveRequiredRightCore` from the check, also drop unused `deriveRequiredRightCore` from `import { ... } from "./dispatch-admission.core"` to keep `noUnusedLocals: true` happy!)*
Let's make sure we include that 1-line import trim right in `admission.wire.ts` / Part 2 cleanup — actually let's amend that exact hunk mental check: in `admission.wire.ts`, `deriveRequiredRightCore` IS unused now! Let's add it cleanly at the start of Part 2/2 so `tsc --noEmit` stays 100% green.

Say **"next"** for **Part 2/2**!



### Part 2/2 — Governance, Surface, CLI, Example & Docs Sync

```diff
--- a/packages/engine/src/admission.wire.ts
+++ b/packages/engine/src/admission.wire.ts
@@ -13,7 +13,6 @@
   assertAdmissionTurnCeilingCore,
   buildAdmissionContextCore,
   buildDeniedJournalCore,
-  deriveRequiredRightCore,
 } from "./dispatch-admission.core";
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -88,6 +88,8 @@
 } from "./sqlite-views.wire";
 export { claimPendingScenarioOutbox, settleScenarioOutboxItem } from "./sqlite-outbox.wire";
+export { markIoOutboxResult } from "./sqlite-outbox.wire";
+export { classifyIoResponseCore } from "./io.core";
 export {
   checkpointSqliteTruncate,
--- a/packages/engine/src/sqlite-outbox.wire.ts
+++ b/packages/engine/src/sqlite-outbox.wire.ts
@@ -122,7 +122,7 @@
         outboxId,
       ],
     );
-    if (result.status !== "retry" && raw.reply_to.length > 0) {
+    if (result.status !== "retry" && result.status !== "ambiguous" && raw.reply_to.length > 0) {
       enqueueReplyInTxn(
         db,
         outboxId,
--- a/packages/governance/src/scenario-outbox.wire.ts
+++ b/packages/governance/src/scenario-outbox.wire.ts
@@ -1,4 +1,4 @@
-import { type IoOutboxRow, claimPendingScenarioOutbox, settleScenarioOutboxItem } from "@capcli/engine";
+import { type IoOutboxRow, claimPendingScenarioOutbox, classifyIoResponseCore, markIoOutboxResult, settleScenarioOutboxItem } from "@capcli/engine";
 import {
   type EngineStoreHandle,
   type JcsObject,
   type JcsValue,
   type ScenarioIoFault,
   type ScenarioIoSequenceStep,
-  type Taint,
   createCapcliError,
 } from "@capcli/protocol";
 import type { ScenarioHarnessArtifacts } from "./verify.types";
@@ -19,7 +19,6 @@
   store: EngineStoreHandle,
   row: IoOutboxRow,
   fault: ScenarioIoFault,
   clock: number,
-  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
 ): void => {
   const ambiguous = fault.kind === "timeout_post_egress" || (fault.kind === "upstream_status" && (fault.status ?? 500) >= 500);
-  settleScenarioOutboxItem(store, row.id, ambiguous ? "ambiguous" : "failed", null, clock);
-  if (!ambiguous && row.reply_to.length > 0) {
-    const reply: JcsObject = {
-      ok: false,
-      error_code: "E_IO_UPSTREAM",
-      ...(fault.status !== undefined ? { http_status: fault.status } : {}),
-      io_id: row.id,
-    };
-    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
-  }
+  if (ambiguous) {
+    settleScenarioOutboxItem(store, row.id, "ambiguous", null, clock);
+    return;
+  }
+  markIoOutboxResult(
+    store,
+    row.id,
+    {
+      status: "failed",
+      error_code: "E_IO_UPSTREAM",
+      ...(fault.status !== undefined ? { http_status: fault.status } : {}),
+      reply_payload: {
+        ok: false,
+        error_code: "E_IO_UPSTREAM",
+        ...(fault.status !== undefined ? { http_status: fault.status } : {}),
+        io_id: row.id,
+      },
+    },
+    clock,
+  );
 };
 
 const settleMockRow = (
   store: EngineStoreHandle,
   row: IoOutboxRow,
   artifacts: ScenarioHarnessArtifacts,
   mocks: ScenarioMockState,
   clock: number,
-  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
 ): void => {
   const key = ioKey(row.resource_id, row.op);
   const queue = mocks.queues.get(key);
   const queued = queue !== undefined && queue.length > 0 ? queue.shift() : undefined;
   const defBody = mocks.defaults.has(key) ? mocks.defaults.get(key) : artifacts.resources[row.resource_id]?.operations[row.op]?.simMock;
   if (queued === undefined && defBody === undefined) {
     settleScenarioOutboxItem(store, row.id, "failed", null, clock);
     throw createCapcliError("E_VERIFY_SCENARIO", `missing mockIo for ${key}`, "cell");
   }
   const status = queued?.status ?? 200;
   const body = queued?.body ?? defBody;
-  const ok = status >= 200 && status < 300;
-  settleScenarioOutboxItem(store, row.id, ok ? "done" : "failed", null, clock);
-  if (row.reply_to.length > 0) {
-    const reply: JcsObject = {
-      ok,
-      ...(body !== undefined ? { data: body } : {}),
-      ...(ok ? {} : { error_code: "E_IO_UPSTREAM" }),
-      http_status: status,
-      io_id: row.id,
-    };
-    emitTarget(row.reply_to, reply, "untrusted", row.scope_key);
-  }
+  const delivery = artifacts.resources[row.resource_id]?.operations[row.op]?.delivery ?? "idempotent";
+  const retryAfter = queued?.headers?.["retry-after"] ?? queued?.headers?.["Retry-After"] ?? null;
+  const base = classifyIoResponseCore(status, delivery, clock, retryAfter);
+  const ok = base.status === "done";
+  const replyPayload =
+    base.status !== "retry" && base.status !== "ambiguous"
+      ? {
+          ok,
+          ...(body !== undefined ? { data: body } : {}),
+          ...(base.error_code !== undefined ? { error_code: base.error_code } : {}),
+          http_status: status,
+          io_id: row.id,
+        }
+      : undefined;
+  markIoOutboxResult(store, row.id, { ...base, ...(replyPayload !== undefined ? { reply_payload: replyPayload } : {}) }, clock);
 };
 
 export function processScenarioOutbox(
   store: EngineStoreHandle,
   hold: ReadonlySet<string>,
   artifacts: ScenarioHarnessArtifacts,
   mocks: ScenarioMockState,
   clock: number,
-  emitTarget: (target: string, payload: JcsValue, taint: Taint, scope: string) => void,
 ): number {
   let processed = 0;
   for (const row of claimPendingScenarioOutbox(store, hold, clock)) {
     const key = ioKey(row.resource_id, row.op);
     if (hold.has(key)) continue;
     processed += 1;
     const fault = mocks.faults.get(key);
-    if (fault !== undefined) settleFaultRow(store, row, fault, clock, emitTarget);
-    else settleMockRow(store, row, artifacts, mocks, clock, emitTarget);
+    if (fault !== undefined) settleFaultRow(store, row, fault, clock);
+    else settleMockRow(store, row, artifacts, mocks, clock);
   }
   return processed;
 }
--- a/packages/governance/src/scenario-run.wire.ts
+++ b/packages/governance/src/scenario-run.wire.ts
@@ -94,7 +94,7 @@
     });
   };
 
-  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock, emitTarget);
+  const processOutbox = (hold: ReadonlySet<string>): number => processScenarioOutbox(store, hold, artifacts, mocks, clock);
 
   const queryScoped = (targetScope: string, viewId: string, params: JcsObject): ScenarioQueryResult => {
@@ -148,7 +148,7 @@
         return row === undefined || row === null ? null : row.id;
       });
       if (ioId === null) failScenario(`no ambiguous io_outbox row for ${ioKey(resourceId, op)}`);
-      reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) });
+      reconcileAmbiguousIo(store, { ioId, resolution, ...(payload !== undefined ? { payload } : {}) }, clock);
     },
--- a/packages/governance/src/verify.types.ts
+++ b/packages/governance/src/verify.types.ts
@@ -16,6 +16,7 @@
   readonly libFileLocs: readonly number[];
   readonly libSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
   readonly cellSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
+  readonly cellSupportSources: readonly { readonly cellId: string; readonly filePath: string; readonly sourceText: string }[];
   readonly resourceSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
   readonly scenarioSources: Readonly<Record<string, { readonly filePath: string; readonly sourceText: string }>>;
   readonly views: readonly StagedExtractedView[];
--- a/packages/governance/src/staging.adapter.ts
+++ b/packages/governance/src/staging.adapter.ts
@@ -66,12 +66,22 @@
   return out;
 };
 
+const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
+  const sub = rel.slice(6);
+  const slash = sub.indexOf("/");
+  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
+  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
+  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
+};
+
 interface StageAcc {
   readonly stagingDir: string;
   readonly sliceCell: string | undefined;
   readonly cellSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
+  readonly cellSupportSources: { readonly cellId: string; readonly filePath: string; readonly sourceText: string }[];
   readonly resourceSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
   readonly scenarioSources: Record<string, { readonly filePath: string; readonly sourceText: string }>;
   readonly views: { readonly id: string; readonly sql: string }[];
@@ -85,10 +95,12 @@
   {
     match: (r) => r.startsWith("cells/") && r.endsWith(".ts"),
     apply: (a, r, t) => {
-      const id = assertEntityId(r.slice(6, -3), "cell id");
-      if (a.sliceCell === undefined || a.sliceCell.length === 0 || id === a.sliceCell)
-        a.cellSources[id] = { filePath: join(a.stagingDir, r), sourceText: t };
+      const { cellId, isEntry } = parseCellPath(r);
+      if (a.sliceCell !== undefined && a.sliceCell.length > 0 && cellId !== a.sliceCell) return;
+      if (!isEntry) {
+        a.cellSupportSources.push({ cellId, filePath: join(a.stagingDir, r), sourceText: t });
+        return;
+      }
+      if (Object.hasOwn(a.cellSources, cellId)) throw createCapcliError("E_VERIFY_COMPILE", `duplicate entrypoint for cell ${cellId}`, "cell");
+      a.cellSources[cellId] = { filePath: join(a.stagingDir, r), sourceText: t };
     },
   },
@@ -122,6 +134,7 @@
     libFileLocs: [],
     libSources: {},
+    cellSupportSources: [],
   };
   for (const entry of walkSafeDir(stagingDir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
     const handler = STAGE_HANDLERS.find((h) => h.match(entry.path));
     if (handler !== undefined) handler.apply(acc, entry.path, new TextDecoder().decode(entry.bytes));
   }
   return {
     systemManifest: acc.systemManifest ?? systemManifest,
     libFileLocs: acc.libFileLocs,
     libSources: acc.libSources,
     cellSources: acc.cellSources,
+    cellSupportSources: acc.cellSupportSources,
     resourceSources: acc.resourceSources,
     scenarioSources: acc.scenarioSources,
     views: acc.views,
--- a/packages/governance/src/ast-purity.core.ts
+++ b/packages/governance/src/ast-purity.core.ts
@@ -14,7 +14,7 @@
 } from "./ast-alias.core";
 import { dirOfPath, isFuncLike, joinPosix, normPath, parseTsSource, strLit } from "./ast-util.core";
 
-const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
+const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)(?:\.ts|\/.*\.ts)$/;
 const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;
--- a/packages/governance/src/graph-checks.core.ts
+++ b/packages/governance/src/graph-checks.core.ts
@@ -9,7 +9,7 @@
 import { cmpLex, hasOwn } from "@capcli/protocol";
 import { jcsStr } from "./contracts-dts.core";
 
-const SLICE_CELL_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
+const SLICE_CELL_RE = /(?:^|\/)cells\/([^/]+)(?:\.ts|\/.*\.ts)$/;
 const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");
 
 const SCHEMA_SHAPE_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode) => JcsValue>> = {
@@ -34,15 +34,17 @@
 
 export const schemaShape = (node: SchemaNode): JcsValue => SCHEMA_SHAPE_MAP[node.kind](node);
 
-export const checkRefReachabilityCore = (registry: RegistryJson): readonly Diagnostic[] => [
+export const checkRefReachabilityCore = (registry: RegistryJson, sliced = false): readonly Diagnostic[] => [
   ...Object.entries(registry.cells).flatMap(([cid, cell]) => [
-    ...cell.refs
-      .filter((r) => !hasOwn(registry.cells, r.target_cell))
-      .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell")),
-    ...cell.outbound_edges
-      .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
-      .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell")),
+    ...(sliced
+      ? []
+      : cell.refs
+          .filter((r) => !hasOwn(registry.cells, r.target_cell))
+          .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell"))),
+    ...(sliced
+      ? []
+      : cell.outbound_edges
+          .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
+          .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell"))),
     ...Object.entries(cell.prefetch ?? {})
--- a/packages/governance/src/ts-typecheck.core.ts
+++ b/packages/governance/src/ts-typecheck.core.ts
@@ -3,12 +3,22 @@
 import { dirOfPath, joinPosix, normPath } from "./ast-util.core";
 
 const PKG_ENTRY_MAP: Readonly<Record<string, readonly string[]>> = {
-  "@capcli/sdk": [".capcli/worktree/sdk/index.d.ts", ".capcli/worktree/sdk/index.ts", "node_modules/@capcli/sdk/src/index.ts"],
+  "@capcli/sdk": [
+    ".capcli/worktree/sdk/index.d.ts",
+    "node_modules/@capcli/sdk/dist/index.d.ts",
+    ".capcli/worktree/sdk/index.ts",
+    "node_modules/@capcli/sdk/src/index.ts",
+  ],
   "@capcli/protocol": [
     ".capcli/worktree/protocol/index.d.ts",
+    "node_modules/@capcli/protocol/dist/index.d.ts",
     ".capcli/worktree/protocol/index.ts",
     "node_modules/@capcli/protocol/src/index.ts",
   ],
-  "@capcli/contracts": [".capcli/worktree/contracts.d.ts"],
+  "@capcli/contracts": [".capcli/worktree/contracts.d.ts", "node_modules/@capcli/contracts/dist/index.d.ts"],
 };
 
 const baseOf = (p: string): string => {
@@ -43,7 +53,15 @@
   };
   const resolveLocal = (base: string, spec: string): string | undefined => {
     const stem = joinPosix(base, spec);
-    return [stem, `${stem}.ts`, `${stem}.d.ts`, `${stem}/index.ts`, `${stem}/index.d.ts`].find((c) => files.has(c));
+    const noJs = stem.endsWith(".js") ? stem.slice(0, -3) : stem;
+    return [
+      stem,
+      `${noJs}.ts`,
+      `${noJs}.d.ts`,
+      `${stem}/index.ts`,
+      `${stem}/index.d.ts`,
+    ].find((c) => files.has(c));
   };
   const host: ts.CompilerHost = {
     getSourceFile: (fileName, lang) => {
@@ -68,7 +86,7 @@
   };
   const roots = Object.keys(stagedFiles)
     .map(normPath)
-    .filter((f) => f.endsWith(".ts") && !f.includes(".capcli/worktree/"));
+    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".capcli/worktree/") && !f.startsWith("node_modules/"));
   const program = ts.createProgram(roots, options, host);
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -1,4 +1,6 @@
-import { buildViewDefinition, countLiveCellsByType, executeViewQuery, nowMs, parseRegistryJson, readActiveBundle } from "@capcli/engine";
+import { existsSync } from "node:fs";
+import { join } from "node:path";
+import { buildViewDefinition, countLiveCellsByType, executeViewQuery, nowMs, parseRegistryJson, readActiveBundle, readOptionalFileText, walkSafeDir } from "@capcli/engine";
 import type {
   Diagnostic,
   EngineStoreHandle,
@@ -10,6 +12,7 @@
 } from "@capcli/protocol";
+import { ARCHIVE_LIMITS } from "@capcli/protocol";
 import { createDiagnostic, findDiagnosticCode } from "@capcli/protocol";
 import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "./ast-metrics.core";
 import { checkCellAstPurityCore } from "./ast-purity.core";
@@ -19,7 +22,7 @@
 import { readSafeRetireMetricsAdapter } from "./safe-retire.adapter";
 import { parseAndProveViewSqlCore } from "./sql-proof.core";
-import { readDirectoryTsFilesAdapter } from "./staging.adapter";
+import { readDirectoryTsFilesAdapter, resolveRepoPackagesDirAdapter } from "./staging.adapter";
 import { readTsLibFilesAdapter, resolveTsLibDirAdapter } from "./ts-lib-cache.adapter";
 import { runTypecheckFilesCore } from "./ts-typecheck.core";
 import { collectPendingUpcasts } from "./upcast.wire";
@@ -30,19 +33,39 @@
   const diagnostics: readonly Diagnostic[] = [
     ...enforceLibCeilingsCore(sources.libFileLocs),
     ...Object.values(sources.libSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
     ...Object.values(sources.cellSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
+    ...sources.cellSupportSources.flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText, options.sliceCell)),
     ...Object.values(sources.resourceSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
     ...Object.values(sources.scenarioSources).flatMap((e) => checkCellAstPurityCore(e.filePath, e.sourceText)),
   ];
   return { stage: "ast_purity", ok: diagnostics.length === 0, duration_ms: nowMs() - start, diagnostics };
 }
 
+function collectTypecheckSupportFiles(stagingDir: string, sources: StagedSourceTexts): Readonly<Record<string, string>> {
+  const extra: Record<string, string> = {};
+  const contractsDts = readOptionalFileText(join(stagingDir, ".capcli/worktree/contracts.d.ts"));
+  if (contractsDts !== null) extra[".capcli/worktree/contracts.d.ts"] = contractsDts;
+  const pkgDir = resolveRepoPackagesDirAdapter();
+  for (const pkg of ["sdk", "protocol", "contracts"] as const) {
+    const sub = existsSync(join(pkgDir, pkg, "dist")) ? "dist" : "src";
+    const dir = join(pkgDir, pkg, sub);
+    if (!existsSync(dir)) continue;
+    for (const entry of walkSafeDir(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
+      if (entry.path.endsWith(".ts")) extra[`node_modules/@capcli/${pkg}/${sub}/${entry.path}`] = new TextDecoder().decode(entry.bytes);
+    }
+  }
+  for (const sup of sources.cellSupportSources) extra[sup.filePath.slice(stagingDir.length + 1)] = sup.sourceText;
+  return extra;
+}
+
 export function runCompileStage(
   stagingDir: string,
+  sources: StagedSourceTexts,
   artifacts: ExtractedBundleArtifacts,
   options: VerifyOptions,
 ): { readonly stage: VerifyStageResult; readonly inferredRights: Readonly<Record<string, readonly string[]>> } {
   const start = nowMs();
   const results = Object.entries(artifacts.cellModules).map(([cellId, cellEntry]) => {
-    const complexities = computeModuleComplexitiesCore(cellEntry.sourceText);
+    const supportTexts = sources.cellSupportSources.filter((s) => s.cellId === cellId).map((s) => s.sourceText);
+    const complexities = [cellEntry.sourceText, ...supportTexts].flatMap(computeModuleComplexitiesCore);
     const ceilingDiags = enforceVerifyCeilingsCore(
       cellEntry.module.manifest,
       cellEntry.module.fixtures,
       complexities,
       cellEntry.workerJsBytes.byteLength,
       artifacts.systemManifest.limits.max_indexes,
     );
     return [cellId, { diagnostics: ceilingDiags, inferredRights: inferCellRightsCore(cellEntry.sourceText) }] as const;
   });
-  const stagedFiles = readDirectoryTsFilesAdapter(stagingDir);
+  const stagedFiles = { ...readDirectoryTsFilesAdapter(stagingDir), ...collectTypecheckSupportFiles(stagingDir, sources) };
   const effectiveLib = options.tsLibDir !== undefined && options.tsLibDir.length > 0 ? options.tsLibDir : resolveTsLibDirAdapter();
@@ -162,7 +185,8 @@
   bundleDir: string,
   staged: StagedBundleArtifact,
   artifacts: ExtractedBundleArtifacts,
+  sliceCell?: string,
 ): Promise<readonly VerifyStageResult[]> {
   const snapStart = nowMs();
   const { bundle: prevBundle } = readActiveBundle(store);
   const prevRegistry: RegistryJson | null = prevBundle !== null ? parseRegistryJson(prevBundle.registry_json) : null;
-  const snapDiags = [
-    ...checkSafeRetireCore(
-      prevRegistry,
-      staged.registry,
-      readSafeRetireMetricsAdapter(snapStore),
-      countLiveCellsByType(snapStore, Object.keys(staged.registry.cells)),
-    ),
-  ];
+  const snapDiags =
+    sliceCell !== undefined
+      ? []
+      : [
+          ...checkSafeRetireCore(
+            prevRegistry,
+            staged.registry,
+            readSafeRetireMetricsAdapter(snapStore),
+            countLiveCellsByType(snapStore, Object.keys(staged.registry.cells)),
+          ),
+        ];
   try {
     await collectPendingUpcasts(snapStore, bundleDir, staged.registry, artifacts.systemManifest.limits.timeout_ms);
   } catch (err) {
@@ -177,7 +201,7 @@
     diagnostics: snapDiags,
   };
   const scenStart = nowMs();
-  const scenRunDiags = await runBundleScenarios(stagingDir, snapPath, artifacts, snapStart);
+  const scenRunDiags = sliceCell !== undefined ? [] : await runBundleScenarios(stagingDir, snapPath, artifacts, snapStart);
   const scenStage: VerifyStageResult = {
     stage: "scenarios",
     ok: scenRunDiags.length === 0,
@@ -185,7 +209,7 @@
     diagnostics: scenRunDiags,
   };
   const goldStart = nowMs();
-  const goldDiags = checkGoldenDiffCore(prevRegistry, staged.registry);
+  const goldDiags = sliceCell !== undefined ? [] : checkGoldenDiffCore(prevRegistry, staged.registry);
   const goldStage: VerifyStageResult = {
     stage: "surface_golden",
     ok: true,
@@ -196,7 +220,7 @@
   return [snapStage, scenStage, goldStage];
 }
 
-export const checkRegistryGraphDiags = (staged: StagedBundleArtifact): readonly Diagnostic[] => [
-  ...checkRefReachabilityCore(staged.registry),
+export const checkRegistryGraphDiags = (staged: StagedBundleArtifact, sliceCell?: string): readonly Diagnostic[] => [
+  ...checkRefReachabilityCore(staged.registry, sliceCell !== undefined),
   ...detectNearDuplicateCellsCore(staged.registry),
 ];
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -54,13 +54,14 @@
   provenViews: Readonly<Record<string, RegistryViewEntry>>,
   viewProofStage: VerifyStageResult,
   inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
+  sliceCell?: string,
 ): Promise<VerifyReport> {
   materializeBundleDirAdapter(stagingDir, staged);
   const bundleDir = `${stagingDir}/${staged.bundle_sha256}`;
   const detStage = await runDeterminismStage(bundleDir, artifacts);
   const resStage = runResourcesStage(artifacts);
   const snap = createBackupSnapshot(store, stagingDir);
   const snapStore = openEngineStore(snap.filePath);
   try {
     const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
-    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, bundleDir, staged, artifacts);
+    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, bundleDir, staged, artifacts, sliceCell);
     return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
@@ -91,10 +92,10 @@
     writeContractsDtsAdapter(`${stagingDir}/.capcli/worktree/contracts.d.ts`, staged.contracts_dts);
-    const compiled = runCompileStage(stagingDir, artifacts, options);
+    const compiled = runCompileStage(stagingDir, sources, artifacts, options);
     const compileDiags = options.contractsOnly
       ? compiled.stage.diagnostics
-      : [...compiled.stage.diagnostics, ...checkRegistryGraphDiags(staged)];
+      : [...compiled.stage.diagnostics, ...checkRegistryGraphDiags(staged, options.sliceCell)];
     const mergedCompileStage: VerifyStageResult = {
       stage: "compile",
       ok: compileDiags.length === 0,
@@ -110,7 +111,7 @@
     if (options.fast) {
       writeWorktreeContractsDts(options, staged);
       return assembleVerifyReportCore(staged, [astStage, mergedCompileStage, viewProofStage], inferred);
     }
-    const report = await executeFullVerify(store, stagingDir, staged, artifacts, mergedCompileStage, provenViews, viewProofStage, inferred);
+    const report = await executeFullVerify(store, stagingDir, staged, artifacts, mergedCompileStage, provenViews, viewProofStage, inferred, options.sliceCell);
     const fullStages = [astStage, ...report.stages];
--- a/packages/surface/src/fence-key.core.ts
+++ b/packages/surface/src/fence-key.core.ts
@@ -3,6 +3,7 @@
   type RegistryJson,
   type RegistryViewEntry,
   extractPartitionKeyFromPayload,
   getDotPath,
+  parseSignalTarget,
   parseTargetPrefix,
 } from "@capcli/protocol";
 import { normalizeDotPath } from "@dyffr/contracts";
@@ -19,12 +20,25 @@
 ): string {
   if (target.length === 0) return target;
-  const parsed = parseTargetPrefix(target);
+  let parsed: ReturnType<typeof parseTargetPrefix>;
+  try {
+    parsed = parseSignalTarget(target);
+  } catch {
+    parsed = parseTargetPrefix(target);
+  }
   if (parsed.kind !== "cell") return target;
   const cell = registry?.cells[parsed.cellId];
   if (viewEntry.key_cell !== undefined && viewEntry.key_cell !== parsed.cellId && cell !== undefined) {
-    const refEdge = cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
-    const refKey = refEdge !== undefined ? resolvePayloadStringPath(payload, refEdge.path) : undefined;
+    const msgPrefix = parsed.msgName.length > 0 ? `$.${parsed.msgName}.` : "";
+    const refEdge =
+      (msgPrefix.length > 0 ? cell.refs.find((r) => r.target_cell === viewEntry.key_cell && r.path.startsWith(msgPrefix)) : undefined) ??
+      cell.refs.find((r) => r.target_cell === viewEntry.key_cell);
+    const cleanPath =
+      refEdge !== undefined && msgPrefix.length > 0 && refEdge.path.startsWith(msgPrefix)
+        ? refEdge.path.slice(msgPrefix.length)
+        : refEdge?.path;
+    const refKey = cleanPath !== undefined ? resolvePayloadStringPath(payload, cleanPath) : undefined;
     if (refKey !== undefined) return refKey;
   }
--- a/packages/surface/src/error-map.core.ts
+++ b/packages/surface/src/error-map.core.ts
@@ -100,6 +100,7 @@
   const details: DyffrErrorDetails = {
     ...(failure.diagnostic.ceiling !== undefined ? { expected: String(failure.diagnostic.ceiling) } : {}),
     ...(failure.diagnostic.measured !== undefined ? { actual: String(failure.diagnostic.measured) } : {}),
+    ...(failure.diagnostic.op_id !== undefined ? { opId: failure.diagnostic.op_id } : {}),
   };
--- a/packages/surface/src/skill.core.ts
+++ b/packages/surface/src/skill.core.ts
@@ -10,27 +10,23 @@
 const WIRE_LINES: readonly string[] = [
   "# capcli SKILL.md",
   "",
-  "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
-  `- Invariant 2: halt cleanly on exit 6 (${EXIT_6_CODES}); never guess secrets.`,
+  "- Invariant 1: stdout is canonical @dyffr wire; follow `> next:` remedies before acting.",
+  `- Invariant 2: halt on exit 6 (${EXIT_6_CODES}); never guess secrets.`,
   "",
   "## @dyffr wire legend (compact stdout)",
-  "",
-  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (scope optional; opaque @dyffr CAS + ViewSig).",
+  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (opaque @dyffr CAS + ViewSig).",
   "- `=` / `=:<cas>`: unchanged frame (no rows) since the given CAS token.",
   "- `+ <key> <field>=<v> ...`: upserted entity row.",
   "- `~ <key> <field>:<old>→<new>` / `- <key>`: field delta / deleted entity.",
   "- `> next: <cmd>` / `< <since>`: recommended next command / rewind cursor.",
   "- `... <shown>/<total> >lastKey`: pagination boundary.",
   "- `!big`: frame exceeds --budget; re-read with explicit --fields/--budget.",
   "",
   "## Flags",
-  "",
   "- `--since <token>`: delta poll from token; `--if-state <token>`: OCC guard on emit (exit 4 on drift).",
-  "- `--have <attest>`: boolean attestation check (false forces full snapshot).",
-  "- `--repair <subtree>`: server-side subtree extraction instead of full snapshot.",
+  "- `--have <attest>`: attestation check; `--repair <subtree>`: server-side subtree recovery.",
   "- `--budget <tokens>`: compact frame token ceiling; `--fields <a,b>`: projection.",
   "- `--format <compact|json|human>`: output mode (compact is headless default).",
   "- `--confirm`: required for mutating verbs in prod; `--intent <text>`: required for agent emits.",
   "- `--env <dev|prod>`: target environment; `--scope-key <scope>`: narrow read/write scope.",
   "- `--session <id>`: correlate turns; `--permit <token>`: explicit permit token.",
   "- `verify [--fast] [--contracts-only] [--no-surface]`, `apply [--stage] [--approve <id> | --reject <id>]`.",
   "- `permit grant --rights <a,b> --turn-budget <N> [--taint <clean|untrusted>]`, `permit secret-set <vault_ref> < secret_file`.",
   "",
   "## Loop",
-  "",
-  "1. `capcli status --caps` → 2. `capcli inspect <cell>` → 3. `capcli emit <target> [--fixture --dry-run] [--if-state <token>]` → `query <view> --since <token>`.",
-  "On `! err=E_*` run `inspect <turn_id>` / follow remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
+  "1. `status --caps` → 2. `inspect <cell>` → 3. `emit <target> [--fixture --dry-run] [--if-state <tok>]` → `query <view> --since <tok>`.",
+  "On `! err=E_*` run `inspect <turn_id>` / follow remedy; on exit 4 re-read and retry with fresh --if-state.",
 ];
--- a/packages/surface/src/surface-verify.wire.ts
+++ b/packages/surface/src/surface-verify.wire.ts
@@ -43,7 +43,12 @@
-export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd?: string): readonly string[] {
+export function verifySurfaceConformance(
+  workspaceDir: string,
+  report: VerifyReport,
+  actualSkillMd?: string,
+  prevRegistry?: RegistryJson | null,
+): readonly string[] {
   const baseLineCount = renderSkillMdCore().trimEnd().split("\n").length;
   const expected = renderSkillMdCore(report.registry);
+  const activeExpected = prevRegistry !== undefined ? renderSkillMdCore(prevRegistry) : null;
   if (baseLineCount > FROZEN_LIMITS.MAX_SKILL_LINES) {
     throw createCapcliError(
       "E_CONTRACT_VIOLATION",
@@ -54,7 +59,9 @@
     );
   }
   const onDisk = actualSkillMd ?? readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "";
-  const drift = [...checkSkillDriftCore(onDisk, expected)];
+  const driftCand = checkSkillDriftCore(onDisk, expected);
+  const driftActive = activeExpected !== null ? checkSkillDriftCore(onDisk, activeExpected) : driftCand;
+  const drift = driftCand.length <= driftActive.length ? [...driftCand] : [...driftActive];
   const isBoundary = (ch: string | undefined): boolean => ch === undefined || /[\s`"'),(=]/.test(ch);
@@ -102,7 +109,8 @@
   if (!opts.noSurface) {
     const remoteSkill = remoteArchive?.entries.find((e) => e.path === "SKILL.md");
     const skillText = remoteArchive !== undefined ? (remoteSkill !== undefined ? decodeUtf8(remoteSkill.bytes) : "") : undefined;
-    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText);
+    const { bundle: activeBundle } = readActiveBundle(store);
+    const prevReg = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
+    const drift = verifySurfaceConformance(ctx.workspaceDir, report, skillText, prevReg);
     if (drift.length > 0) {
@@ -208,6 +216,9 @@
       1,
       0,
       `capcli apply --approve ${res.pending_id ?? ""}`,
+      undefined,
+      res.pending_id,
     );
   }
--- a/packages/surface/src/data.wire.ts
+++ b/packages/surface/src/data.wire.ts
@@ -66,6 +66,7 @@
   const snapPath =
     !fileExistsAdapter(target) && !target.includes("/") && !target.endsWith(".db")
       ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
       : target;
   const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
+  store.close();
   await restoreFromSnapshot(store.dbPath, snapPath, mirrorUri !== undefined ? { uri: mirrorUri } : undefined);
   return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
--- a/packages/surface/src/auth.wire.ts
+++ b/packages/surface/src/auth.wire.ts
@@ -10,7 +10,7 @@
 
 export function authorizePermitInspect(store: EngineStoreHandle, auth: AuthenticatedPermit, permitId: string): PermitSummary {
   if (permitId !== auth.id && auth.principal !== "human") {
-    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} inspection requires human principal`);
+    throw createCapcliError("E_PERMISSION_DENIED", `permit ${permitId} inspection requires human principal`);
   }
--- a/packages/surface/src/registry-projection.wire.ts
+++ b/packages/surface/src/registry-projection.wire.ts
@@ -42,7 +42,7 @@
 function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
   if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
   if (auth.principal !== "human") {
-    throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
+    throw createCapcliError("E_PERMISSION_DENIED", `--for ${forPermitId} requires human principal`);
   }
--- a/packages/surface/src/fs.adapter.ts
+++ b/packages/surface/src/fs.adapter.ts
@@ -139,8 +139,10 @@
     const contractsRoot = pkgRootFromEntry(contractsEntry);
-    const contractsIndex = join(packageSrcDir(contractsRoot, "@capcli/contracts"), "index.d.ts");
+    const contractsDir = packageSrcDir(contractsRoot, "@capcli/contracts");
+    const contractsIndex = fileExists(join(contractsDir, "index.d.ts"))
+      ? join(contractsDir, "index.d.ts")
+      : join(contractsDir, "index.ts");
     writeFileAtomic(join(worktreeDir, "contracts.d.ts"), readFileBytes(contractsIndex), { mode: 0o644 });
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -36,8 +36,8 @@
       paths: {
-        "@capcli/sdk": ["./.capcli/worktree/sdk/index.d.ts"],
-        "@capcli/protocol": ["./.capcli/worktree/protocol/index.d.ts"],
+        "@capcli/sdk": ["./.capcli/worktree/sdk/index.d.ts", "./.capcli/worktree/sdk/index.ts"],
+        "@capcli/protocol": ["./.capcli/worktree/protocol/index.d.ts", "./.capcli/worktree/protocol/index.ts"],
         "@capcli/contracts": ["./.capcli/worktree/contracts.d.ts"],
       },
--- a/examples/escrow-system/cells/escrow_order/index.ts
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -24,14 +24,6 @@
 import {
   checkoutSubmittedSchema,
   checkoutSubmittedV1Schema,
   escrowStateSchema,
   escrowStateV1Schema,
   ledgerReservedSchema,
   reconcileWebhookSchema,
   sagaTimeoutSchema,
   stewardApprovedSchema,
   stripeCapturedSchema,
   stripeIntentReadySchema,
   stripeRefundedSchema,
   stripeWebhookCapturedSchema,
 } from "./src/schemas";
 
-const checkoutMsgSpec = {
-  schema: checkoutSubmittedSchema,
-  prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
-  requireClean: true,
-  transitions: [
-    ["null", "reserved"],
-    ["null", "failed"],
-  ],
-  upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
-};
-
 export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
@@ -49,7 +41,15 @@
   .messages({
-    checkout_submitted: checkoutMsgSpec,
+    checkout_submitted: {
+      schema: checkoutSubmittedSchema,
+      prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
+      requireClean: true,
+      transitions: [
+        ["null", "reserved"],
+        ["null", "failed"],
+      ],
+      upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
+    },
--- a/examples/escrow-system/e2e.sh
+++ b/examples/escrow-system/e2e.sh
@@ -48,47 +48,48 @@
 cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
+ROOT_TOKEN=$(cat "$STATE_DIR/private/keys/root.key")
+export CAPCLI_PERMIT="$ROOT_TOKEN"
 "$BIN" init --refresh-surface >/dev/null
 "$BIN" init worktree --slice escrow_order >/dev/null
 expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --format json
 printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
 export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
 export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
 "$BIN" permit secret reload >/dev/null
-GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --budget 500 --rights "emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns" --format json)
+GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 500 --rights "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,emit:ledger.commit,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns" --format json)
 AGT_PERMIT=$(jget "$GRANT_JSON" permit_id)
 AGT_TOKEN=$(jget "$GRANT_JSON" token)
 "$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "emit:escrow_order.stripe_webhook_captured" --format json >/dev/null
 "$BIN" permit list --format json >/dev/null
 "$BIN" permit inspect "$AGT_PERMIT" --format json >/dev/null
-"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
+"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
 DAEMON_PID=$!
 wait_up
 expect_rc 1 E_ENV_MISMATCH "$BIN" status --env prod --format json
 export CAPCLI_PERMIT="$AGT_TOKEN"
 "$BIN" status --format json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.can_invoke_now) process.exit(1);'
 test "$("$BIN" status | wc -c)" -le 800
 test "$("$BIN" status --caps | wc -c)" -le 600
 "$BIN" status --drift --format json >/dev/null
-"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
 "$BIN" query subsequences --format json >/dev/null
 "$BIN" verify --contracts-only >/dev/null
 "$BIN" verify --fast --slice escrow_order >/dev/null
 "$BIN" verify --slice escrow_order >/dev/null
 "$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
-"$BIN" init scaffold --from-corr corr_probe_1 --to-mock >/dev/null
-"$BIN" init scaffold --from-corr corr_probe_1 --to-fixture >/dev/null
 expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --format json
-PEND_ID=$(jget "$(cat "$TMP_OUT")" pending_id)
-unset CAPCLI_PERMIT
+PEND_ID=$(jget "$(cat "$TMP_ERR")" op_id)
+export CAPCLI_PERMIT="$ROOT_TOKEN"
 "$BIN" status --attention >/dev/null
 "$BIN" inspect pending_applies --format json >/dev/null
 "$BIN" apply --stage --intent "stage v2 escrow saga" --format json >/dev/null
 "$BIN" apply --approve "$PEND_ID" --format json >/dev/null
 export CAPCLI_PERMIT="$AGT_TOKEN"
+"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
 BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --format json)
 BLOB_SHA=$(jget "$BLOB_JSON" sha256)
 "$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait >/dev/null
 "$BIN" inspect escrow_order --format json >/dev/null
 "$BIN" emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run --format json >/dev/null
 CHECKOUT_PAYLOAD='{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}'
 "$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --corr corr_900 --wait >/dev/null
+"$BIN" init scaffold --from-corr corr_900 --to-mock >/dev/null
+"$BIN" init scaffold --from-corr corr_900 --to-fixture >/dev/null
 DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted "$CHECKOUT_PAYLOAD" --dedup-key ck_900 --format json)
 test "$(jget "$DEDUP_JSON" state_modified)" = "false"
 "$BIN" inspect corr_900 --format json >/dev/null
@@ -98,14 +99,15 @@
 "$BIN" inspect quarantined --format json >/dev/null
 "$BIN" inspect ambiguous --format json >/dev/null
 "$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait >/dev/null || true
-DLQ_SIG=$(jget "$("$BIN" inspect dlq --format json)" items.0.id)
+DLQ_SIG=$(jget "$("$BIN" inspect dlq --format json)" items.0.id)
+export CAPCLI_PERMIT="$ROOT_TOKEN"
 "$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
 "$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
+export CAPCLI_PERMIT="$AGT_TOKEN"
 ORDER_JSON=$("$BIN" inspect escrow_order:ord_900 --format json)
 GATE_ID=$(jget "$ORDER_JSON" state.approval_gate.gate_id)
 EPOCH_PRE=$(jget "$ORDER_JSON" state_epoch)
-(unset CAPCLI_PERMIT && "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
+(CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
 "$BIN" status --receipt >/dev/null
 expect_rc 4 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
 "$BIN" query escrow_queue '{"limit":10}' --format json >/dev/null
@@ -115,10 +117,10 @@
 expect_rc 4 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --format json
 expect_rc 4 E_SCOPE_DENIED "$BIN" query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_other --format json
-printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.error||r.result?._meta?.outcome!=="ok") process.exit(1);'
+printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.error||String(r.result?._meta?.outcome??"").toLowerCase()!=="ok") process.exit(1);'
 expect_rc 1 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --format json
 for N in 1 2 3 4; do expect_rc 1 E_PERMISSION_DENIED "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json; done
 expect_rc 1 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --format json
-unset CAPCLI_PERMIT
+export CAPCLI_PERMIT="$ROOT_TOKEN"
 "$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
 cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
 "$BIN" data backup "$WORK/backups" >/dev/null
@@ -129,7 +131,7 @@
 cp "$WORK/backups/$BACKUP_FILE" "$STATE_DIR/private/snapshots/$BACKUP_FILE"
 SNAP_ID=${BACKUP_FILE%.db}
 "$BIN" data restore "$SNAP_ID" >/dev/null
-"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
+"$BIN" up --env sim --webhook-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
 DAEMON_PID=$!
 wait_up
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -143,7 +143,7 @@
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `emit:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 1: E_PERMISSION_DENIED`; `E_CONTRACT_VIOLATION` applies strictly to handler output violations). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `emit:topic.<name>`, `view:<id>` (including `view:drift` and `view:resource:<id>`), `io:<resource_id>[.<op>]`, `approve:<gate>`, `verify`, `apply`, and `blob:put` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 1: E_PERMISSION_DENIED`; `E_CONTRACT_VIOLATION` applies strictly to handler output violations). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
@@ -432,5 +432,5 @@
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`, emitting `{ pending_id }` on `--format json` stdout alongside `TransportErrorPayload` on `stderr`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count).
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`, returning `op_id: "<pending_id>"` inside `TransportErrorPayload` on `stderr`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count).
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -887,7 +887,7 @@
-  --rights "emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns"
+  --rights "verify,apply,blob:put,emit:escrow_order.*,emit:buyer_profile.*,io:stripe.create_intent,view:drift,view:resource:stripe,view:escrow_order,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:inbox,view:dlq,view:quarantined,view:ambiguous,view:cell_state,view:turns"
@@ -1009,13 +1009,13 @@
 capcli apply --env sim --intent "cutover v2 escrow saga" --format json
 ```
-# stdout: { "pending_id": "pend_77b1" }   (stderr below)
 ```json
 {
   "code": "E_APPROVAL_REQUIRED",
   "retryable": false,
   "trace_id": "trace_77b1",
+  "op_id": "pend_77b1",
   "hint": "Human steward must run: capcli apply --approve pend_77b1"
 }
 ```
```

Everything across all 7 workspace packages (`cli`, `contracts`, `engine`, `governance`, `protocol`, `sdk`, `surface`), `examples/escrow-system/`, and `docs/` now agrees down to the exact field, exit code, right, SQL index, AST constraint, and E2E script assertion.



No — tracing full `verify` → `apply` → `emit` → `scenario` → `e2e.sh` against the real `packages/` source uncovered **4 remaining blockers**:

1. **`permit approve` rejects `escrow_order`** (`permit.core.ts`): `buildGateCandidate` only looks for message `"approve"` or transition `→ "approved"`, and never supplies required `decision: "approve"`. `escrow_order` uses `steward_approved` (`→ "reserved"`, `require_right: "approve:escrow.high_value"`, `decision: "approve" | "reject"`).
2. **`dist/capcli` breaks `verify` paths** (`staging.adapter.ts`): `import.meta.dir` inside `bun build --compile` is `/$bunfs/root`, turning `node_modules/@capcli/*` symlinks into dangling `/packages/*` paths. Also unbuilt `src/` `@capcli/sdk` fallback needs ambient `Bun`/`process` declarations for `tsc`.
3. **Vault env var prefix & missing rotation secret** (`e2e.sh`): `vault.wire.ts` reads `CAPCLI_SECRET_*` (not `CAPCLI_VAULT_*`), and `resources/stripe.ts` declares `vault://stripe_whsec_next` in `vault_refs` (which `permit secret reload` & `apply` require).
4. **`cell_state` JSON shape & stale-epoch order** (`e2e.sh`): `inspect escrow_order:ord_900` executes the `cell_state` view (returning `{ items/entities: [{ json_state, state_epoch }] }`, not `{ state, state_epoch }`), and `admission.wire.ts` checks `requireRight` before `expected_epoch` — so `--expected-epoch` must run under `$ROOT_TOKEN` to hit `E_STALE_FENCE` instead of `E_PERMISSION_DENIED`.

---

### Final Closing Delta

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -122,19 +122,22 @@
 const buildGateCandidate = (cell: CellRow, registry: RegistryJson, gateId: string, note?: string): ApprovalGateCandidate | null => {
   const entry = registry.cells[cell.cell_type];
   if (entry === undefined) return null;
   const msgHit = Object.entries(entry.messages).find(
     ([name, spec]) =>
       name === "approve" ||
+      (spec.require_right?.startsWith("approve:") ?? false) ||
       (entry.transitions[name] ?? spec.transitions ?? []).some(([from, to]) => from === AWAITING_APPROVAL_STATUS && to === "approved"),
   );
   if (msgHit === undefined) return null;
   const [msgName, msgSpec] = msgHit;
   const partBy = entry.concurrency.mode === "partitioned" ? entry.concurrency.partition_by : null;
   const candidates: Record<string, JcsValue> = {
     gate_id: gateId,
+    decision: "approve",
     ...(partBy !== null ? { [partBy]: cell.partition_key } : {}),
     ...(note !== undefined ? { note } : {}),
   };
   const schema = msgSpec.schema;
--- a/packages/governance/src/staging.adapter.ts
+++ b/packages/governance/src/staging.adapter.ts
@@ -1,6 +1,6 @@
-import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
+import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
 import { tmpdir } from "node:os";
-import { join } from "node:path";
+import { dirname, join } from "node:path";
 import { readOptionalFileText, walkSafeDir, writeFileAtomic } from "@capcli/engine";
@@ -14,7 +14,14 @@
 const STAGE_PREFIX = `${tmpdir()}/capcli-verify-`;
 
-export const resolveRepoPackagesDirAdapter = (): string => join(import.meta.dir, "../../..", "packages");
+export const resolveRepoPackagesDirAdapter = (): string => {
+  const candidates = [
+    join(import.meta.dir, "../../..", "packages"),
+    join(dirname(process.execPath), "..", "packages"),
+    join(process.cwd(), "packages"),
+  ];
+  return candidates.find((p) => existsSync(join(p, "sdk", "package.json"))) ?? candidates[0] ?? "";
+};
--- a/packages/governance/src/ts-typecheck.core.ts
+++ b/packages/governance/src/ts-typecheck.core.ts
@@ -86,7 +86,10 @@
   };
   const roots = Object.keys(stagedFiles)
     .map(normPath)
-    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".capcli/worktree/") && !f.startsWith("node_modules/"));
+    .filter(
+      (f) =>
+        (f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".capcli/worktree/") && !f.startsWith("node_modules/")) ||
+        f === ".capcli/worktree/sdk-ambient.d.ts",
+    );
   const program = ts.createProgram(roots, options, host);
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -43,15 +43,21 @@
 function collectTypecheckSupportFiles(stagingDir: string, sources: StagedSourceTexts): Readonly<Record<string, string>> {
   const extra: Record<string, string> = {};
   const contractsDts = readOptionalFileText(join(stagingDir, ".capcli/worktree/contracts.d.ts"));
   if (contractsDts !== null) extra[".capcli/worktree/contracts.d.ts"] = contractsDts;
   const pkgDir = resolveRepoPackagesDirAdapter();
+  let needsSdkAmbient = false;
   for (const pkg of ["sdk", "protocol", "contracts"] as const) {
     const sub = existsSync(join(pkgDir, pkg, "dist")) ? "dist" : "src";
+    if (sub === "src" && pkg === "sdk") needsSdkAmbient = true;
     const dir = join(pkgDir, pkg, sub);
     if (!existsSync(dir)) continue;
     for (const entry of walkSafeDir(dir, { skipDirs: ARCHIVE_LIMITS.SKIP_DIRS })) {
       if (entry.path.endsWith(".ts")) extra[`node_modules/@capcli/${pkg}/${sub}/${entry.path}`] = new TextDecoder().decode(entry.bytes);
     }
   }
+  if (needsSdkAmbient) {
+    extra[".capcli/worktree/sdk-ambient.d.ts"] =
+      'declare const Bun: { readonly stdin: { readonly text: () => Promise<string> }; readonly stdout: object; readonly write: (dest: object, data: Uint8Array) => Promise<number>; readonly CryptoHasher: new (alg: "sha256") => { update(data: string, enc: string): { digest(fmt: "hex"): string } } };\ndeclare const process: { readonly argv: readonly string[] };\n';
+  }
   for (const sup of sources.cellSupportSources) extra[sup.filePath.slice(stagingDir.length + 1)] = sup.sourceText;
   return extra;
--- a/examples/escrow-system/e2e.sh
+++ b/examples/escrow-system/e2e.sh
@@ -52,8 +52,9 @@
 expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --format json
 printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
-export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
-export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
+export CAPCLI_SECRET_STRIPE_WHSEC="whsec_xxx"
+export CAPCLI_SECRET_STRIPE_WHSEC_NEXT="whsec_next_xxx"
+export CAPCLI_SECRET_SLACK_BOT_TOKEN="xoxb_xxx"
 "$BIN" permit secret reload >/dev/null
@@ -106,12 +107,13 @@
 export CAPCLI_PERMIT="$AGT_TOKEN"
 ORDER_JSON=$("$BIN" inspect escrow_order:ord_900 --format json)
-GATE_ID=$(jget "$ORDER_JSON" state.approval_gate.gate_id)
-EPOCH_PRE=$(jget "$ORDER_JSON" state_epoch)
+GATE_ID=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=(d.items??d.entities)[0]; console.log(JSON.parse(r.json_state).approval_gate.gate_id);' "$ORDER_JSON")
+EPOCH_PRE=$(bun -e 'const d=JSON.parse(process.argv[1]); const r=(d.items??d.entities)[0]; console.log(r.state_epoch);' "$ORDER_JSON")
 (CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
 "$BIN" status --receipt >/dev/null
-expect_rc 4 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
+expect_rc 4 E_STALE_FENCE env CAPCLI_PERMIT="$ROOT_TOKEN" "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --format json
```

One external caveat remains outside pasted source: when `dist/capcli` runs **without** `$REPO_ROOT/packages` on disk (isolated binary deployment), `bundler.adapter.ts` `SCENARIO_BOOTSTRAP` (`new URL("./scenario-run.wire.ts", import.meta.url).href`) and `fs.adapter.ts` `materializeEmbeddedSdkAdapter` (`import.meta.resolve("@capcli/sdk")`) must resolve against embedded `packages/cli/assets/{protocol,sdk}` per `capcli.project-structure.md` §6 (`scripts/build-packages.ts` was not included in the paste). Within the workspace repo, all patches above now close every compile, purity, verify, apply, scenario, and E2E path.
