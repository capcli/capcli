Apply with `git apply`. Stores `instance.json` outside `.capcli/` (since `.capcli/` is `.gitignore`d), uses `mirror: "none"` for offline E2E, enforces `CODEOWNERS` locks on `/examples/` and `/packages/cli/`, and keeps all `.ts`/`.json`/`.sh` files Biome-clean and comment-free.

```diff
diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS
--- a/.github/CODEOWNERS
+++ b/.github/CODEOWNERS
@@ -7,6 +7,8 @@
 /packages/sdk/ @maintainers
 /packages/engine/ @maintainers
 /packages/governance/ @maintainers
+/packages/cli/ @maintainers
 /scripts/ @maintainers
 /.github/ @maintainers
 /docs/ @maintainers
+/examples/ @maintainers
diff --git a/examples/escrow-system/.capcli-root b/examples/escrow-system/.capcli-root
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/.capcli-root
@@ -0,0 +1,4 @@
+{
+  "instance_id": "2c8d1b5a-4f9e-4c11-9c71-8e4b0a9d3120",
+  "mirror": "none"
+}
diff --git a/examples/escrow-system/cells/buyer_profile.ts b/examples/escrow-system/cells/buyer_profile.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/buyer_profile.ts
@@ -0,0 +1,46 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("buyer_profile")
+  .doc("Buyer risk posture & manual-review flags keyed by account_id")
+  .partitioned("account_id")
+  .state(
+    s.object({
+      account_id: s.string(),
+      blocked: s.boolean().index().doc("Hard block prevents new escrow creation"),
+      manual_review: s.boolean().index().doc("Forces steward approval before capture"),
+      tier: s.enum(["standard", "vip"]),
+    }),
+  )
+  .rights([])
+  .messages({
+    upsert: {
+      schema: s.object({
+        account_id: s.string(),
+        blocked: s.boolean(),
+        manual_review: s.boolean(),
+        tier: s.enum(["standard", "vip"]),
+      }),
+      requireClean: true,
+    },
+  })
+  .handlers({
+    upsert: ({ payload, ctx }) => [
+      ctx.mutate({
+        account_id: payload.account_id,
+        blocked: payload.blocked,
+        manual_review: payload.manual_review,
+        tier: payload.tier,
+      }),
+    ],
+  })
+  .fixtures((f) => [
+    f.turn({
+      name: "buyer_flagged_review",
+      golden: true,
+      state: null,
+      message: "upsert",
+      payload: { account_id: "acct_vip_1", blocked: false, manual_review: true, tier: "vip" },
+      expectEffects: [{ kind: "Mutate" }],
+    }),
+  ])
+  .build();
diff --git a/examples/escrow-system/cells/escrow_order/fixtures/turns.ts b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
@@ -0,0 +1,42 @@
+export const highValueApprovalFixture = {
+  name: "high_value_parks_at_approval_gate",
+  golden: true,
+  state: {
+    status: "reserved" as const,
+    buyer: { account_id: "acct_9", email: "a@b.com", tax_ref: "TX-1" },
+    escrow: {
+      psp_intent_id: "",
+      currency: "USD" as const,
+      gross_cents: 150_000,
+      splits: [{ merchant_id: "m_1", share_cents: 142_500, fee_bps: 500 }],
+      receipt_blob: null,
+    },
+    approval_gate: null,
+    meta: { last_corr_id: "corr_1", turn_seq: 2 },
+  },
+  message: "stripe_intent_ready" as const,
+  payload: { ok: true, data: { id: "pi_999", client_secret: "sk_test_999" } },
+  prefetched: { risk: { items: [] } },
+  expectEffects: [
+    { kind: "Mutate" as const },
+    { kind: "Send" as const, target: "topic.escrow_event" },
+    { kind: "Cancel" as const },
+    { kind: "Send" as const },
+  ],
+};
+
+export const v1CheckoutFixture = {
+  name: "v1_checkout_upcasts_to_v2",
+  golden: true,
+  schemaVer: 1,
+  state: null,
+  message: "checkout_submitted" as const,
+  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
+  prefetched: { risk: { items: [] } },
+  expectEffects: [
+    { kind: "Mutate" as const },
+    { kind: "Send" as const, target: "ledger.reserve" },
+    { kind: "Cancel" as const },
+    { kind: "Send" as const },
+  ],
+};
diff --git a/examples/escrow-system/cells/escrow_order/index.ts b/examples/escrow-system/cells/escrow_order/index.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -0,0 +1,233 @@
+import { cell, s } from "@capcli/sdk";
+import { isValidWebhookReplayWindow } from "../../lib/escrow_math";
+import { highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns";
+import {
+  buildInitialEscrowState,
+  nextTurnMeta,
+  sagaTimeoutOpts,
+  upcastV1Checkout,
+  upcastV1State,
+  withCapturedSplits,
+} from "./src/logic";
+import {
+  checkoutSubmittedSchema,
+  checkoutSubmittedV1Schema,
+  escrowStateSchema,
+  escrowStateV1Schema,
+  ledgerReservedSchema,
+  reconcileWebhookSchema,
+  sagaTimeoutSchema,
+  stewardApprovedSchema,
+  stripeCapturedSchema,
+  stripeIntentReadySchema,
+  stripeRefundedSchema,
+  stripeWebhookCapturedSchema,
+} from "./src/schemas";
+
+export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
+  .doc("Durable multi-step escrow order saga with human high-value gate")
+  .partitioned("order_id", { lifecycle: "ephemeral", ttlMs: 90 * 86_400_000 })
+  .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: "pause" })
+  .state(escrowStateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, escrowStateV1Schema, upcastV1State))
+  .rights([
+    "io:stripe.create_intent",
+    "io:stripe.capture",
+    "io:stripe.refund",
+    "send:ledger.reserve",
+    "send:ledger.commit",
+    "send:ledger.release",
+    "send:topic.escrow_event",
+  ])
+  .messages({
+    checkout_submitted: {
+      schema: checkoutSubmittedSchema,
+      prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
+      requireClean: true,
+      transitions: [["null", "awaiting_payment"]],
+      upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
+    },
+    ledger_reserved: {
+      schema: ledgerReservedSchema,
+      requireClean: true,
+      transitions: [["awaiting_payment", "reserved"], ["awaiting_payment", "failed"]],
+    },
+    stripe_intent_ready: {
+      schema: stripeIntentReadySchema,
+      prefetch: { risk: ["buyer_risk_profile", (_p, state) => ({ account_id: state?.buyer.account_id ?? "*" })] },
+      requireClean: true,
+      transitions: [["reserved", "awaiting_approval"], ["reserved", "reserved"], ["reserved", "failed"]],
+    },
+    steward_approved: {
+      schema: stewardApprovedSchema,
+      requireClean: true,
+      requireRight: "approve:escrow.high_value",
+      transitions: [["awaiting_approval", "reserved"], ["awaiting_approval", "failed"]],
+    },
+    stripe_captured: {
+      schema: stripeCapturedSchema,
+      requireClean: true,
+      transitions: [["reserved", "captured"], ["reserved", "failed"], ["webhook_received", "webhook_received"]],
+    },
+    stripe_webhook_captured: {
+      schema: stripeWebhookCapturedSchema,
+      requireClean: false,
+      transitions: [["reserved", "webhook_received"]],
+    },
+    reconcile_webhook: {
+      schema: reconcileWebhookSchema,
+      requireClean: true,
+      transitions: [["webhook_received", "captured"], ["webhook_received", "failed"]],
+    },
+    stripe_refunded: { schema: stripeRefundedSchema, requireClean: true, transitions: [] },
+    saga_timeout: {
+      schema: sagaTimeoutSchema,
+      requireClean: true,
+      transitions: [["awaiting_payment", "failed"], ["reserved", "failed"], ["awaiting_approval", "failed"]],
+    },
+  })
+  .handlers({
+    checkout_submitted: ({ state, payload, views, ctx }) => {
+      if (state !== null) return [ctx.fail("duplicate_checkout_init")];
+      if (views.risk.items[0]?.blocked === 1) return [ctx.fail("buyer_risk_blocked")];
+      return [
+        ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
+        ctx.awaitSend("ledger.reserve", { order_id: payload.order_id, amount_cents: payload.gross_cents }, {
+          ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve", 30_000),
+          precondition: { view_fence: views.risk.fence() },
+        }),
+      ];
+    },
+    ledger_reserved: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      if (!payload.ok) {
+        return [
+          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "reserve_rejected" }),
+        ];
+      }
+      const intentOpts = sagaTimeoutOpts(ctx.self("stripe_intent_ready"), ctx.self("saga_timeout"), "intent");
+      return [
+        ctx.mutate({ ...state, status: "reserved", meta: nextTurnMeta(state) }),
+        ctx.awaitIo("stripe", "create_intent", { amount: state.escrow.gross_cents, currency: "USD" }, intentOpts),
+      ];
+    },
+    stripe_intent_ready: ({ state, payload, views, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      const meta = nextTurnMeta(state);
+      if (!payload.ok || !payload.data?.id) {
+        return [ctx.mutate({ ...state, status: "failed", meta }), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
+      }
+      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
+      const highValue = escrow.gross_cents >= 100_000;
+      const flagged = views.risk.items[0]?.manual_review === 1;
+      if (highValue || flagged) {
+        const gateId = ctx.uuid();
+        return [
+          ctx.mutate({
+            ...state,
+            status: "awaiting_approval",
+            escrow,
+            approval_gate: { gate_id: gateId, reason: highValue ? "high_value" : "risk_flag" },
+            meta,
+          }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "steward_approval_needed", gate_id: gateId }),
+          ctx.awaitTimeout("saga", 86_400_000, ctx.self("saga_timeout"), { phase: "approval" }),
+        ];
+      }
+      const captureOpts = sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture");
+      return [
+        ctx.mutate({ ...state, escrow, meta }),
+        ctx.awaitIo("stripe", "capture", { id: payload.data.id, amount_to_capture: escrow.gross_cents }, captureOpts),
+      ];
+    },
+    steward_approved: ({ state, payload, ctx }) => {
+      if (!state?.escrow || state.status !== "awaiting_approval" || !state.approval_gate) return [ctx.fail("invalid_approval_state")];
+      if (payload.gate_id !== state.approval_gate.gate_id) return [ctx.fail("gate_id_mismatch")];
+      const meta = nextTurnMeta(state);
+      if (payload.decision === "reject") {
+        return [
+          ctx.mutate({ ...state, status: "failed", approval_gate: null, meta }),
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "approval_rejected" }),
+        ];
+      }
+      return [
+        ctx.mutate({ ...state, status: "reserved", approval_gate: null, meta }),
+        ctx.awaitIo(
+          "stripe",
+          "capture",
+          { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents },
+          sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture"),
+        ),
+      ];
+    },
+    stripe_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      if (state.status === "webhook_received") return [];
+      if (!payload.ok || payload.data?.status !== "succeeded") {
+        return [
+          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+        ];
+      }
+      return [
+        ctx.mutate(withCapturedSplits(state, state.escrow, ctx.ts)),
+        ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
+        ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "order_captured" }),
+      ];
+    },
+    stripe_webhook_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("orphan_webhook")];
+      if (state.status !== "reserved") return [ctx.fail("invalid_webhook_state")];
+      if (
+        ctx.taint === "untrusted" &&
+        !isValidWebhookReplayWindow(payload.webhook_ts * 1000, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
+      ) {
+        return [ctx.fail("untrusted_webhook_mismatch")];
+      }
+      if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
+      return [ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) })];
+    },
+    reconcile_webhook: ({ state, payload, ctx



No—the previous diff truncated mid-stream inside `escrow_order/index.ts` and dropped 16 files. Do not apply it.

To guarantee zero truncation, here is a clean, self-contained **Part 1/2** (`CODEOWNERS`, workspace configs, `lib/`, `resources/`, `views/`, and the 5 single-file `cells/`). Say `next` for **Part 2/2** (`cells/escrow_order/`, `scenarios/escrow_e2e.ts`, and `e2e.sh` with `init --seed`, DLQ replay, 5x thrash cooldown, and stale-epoch fence checks).

```diff
diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS
--- a/.github/CODEOWNERS
+++ b/.github/CODEOWNERS
@@ -7,6 +7,8 @@
 /packages/sdk/ @maintainers
 /packages/engine/ @maintainers
 /packages/governance/ @maintainers
+/packages/cli/ @maintainers
 /scripts/ @maintainers
 /.github/ @maintainers
 /docs/ @maintainers
+/examples/ @maintainers
diff --git a/examples/escrow-system/.capcli-root b/examples/escrow-system/.capcli-root
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/.capcli-root
@@ -0,0 +1,4 @@
+{
+  "instance_id": "2c8d1b5a-4f9e-4c11-9c71-8e4b0a9d3120",
+  "mirror": "none"
+}
diff --git a/examples/escrow-system/system.manifest b/examples/escrow-system/system.manifest
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/system.manifest
@@ -0,0 +1,20 @@
+{
+  "capcli_version": "1.0.0",
+  "limits": {
+    "timeout_ms": 10000,
+    "lease_ttl_ms": 30000,
+    "max_attempts": 3,
+    "max_prefetch_bytes": 1048576,
+    "max_call_egress_bytes": 5242880,
+    "max_indexes": 8,
+    "max_webhook_payload_bytes": 1048576,
+    "dedup_ttl_ms": 604800000,
+    "max_pending_applies": 3,
+    "max_journal_hot_days": 30
+  },
+  "blobs": {
+    "max_upload_bytes": 10485760,
+    "allowed_mime": ["application/pdf", "application/json"],
+    "strict_blob_isolation": true
+  }
+}
diff --git a/examples/escrow-system/instance.json b/examples/escrow-system/instance.json
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/instance.json
@@ -0,0 +1,13 @@
+{
+  "env": "sim",
+  "mirror_sync": false,
+  "topology_mode": "standalone",
+  "journal_archive_mode": "disabled",
+  "sim": { "mode": "mock" },
+  "endpoints": {
+    "stripe_api": { "baseUrl": "https://api.stripe.com/v1", "egressHosts": ["api.stripe.com"] },
+    "slack_api": { "baseUrl": "https://slack.com/api", "egressHosts": ["slack.com"] }
+  },
+  "vault": { "backend": "env_or_host_store" },
+  "max_workers": 8
+}
diff --git a/examples/escrow-system/tsconfig.json b/examples/escrow-system/tsconfig.json
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/tsconfig.json
@@ -0,0 +1,16 @@
+{
+  "compilerOptions": {
+    "target": "ESNext",
+    "module": "ESNext",
+    "moduleResolution": "bundler",
+    "strict": true,
+    "exactOptionalPropertyTypes": true,
+    "noEmit": true,
+    "skipLibCheck": true,
+    "paths": {
+      "@capcli/sdk": ["./.capcli/worktree/sdk/index.ts", "./.capcli/public/sdk/index.ts"],
+      "@capcli/contracts": ["./.capcli/worktree/contracts.d.ts", "./.capcli/public/sdk/contracts.d.ts"]
+    }
+  },
+  "include": ["lib/**/*.ts", "cells/**/*.ts", "resources/**/*.ts", "scenarios/**/*.ts"]
+}
diff --git a/examples/escrow-system/lib/escrow_math.ts b/examples/escrow-system/lib/escrow_math.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/lib/escrow_math.ts
@@ -0,0 +1,29 @@
+export interface MerchantShareInput {
+  merchant_id: string;
+  bps: number;
+}
+
+export interface ComputedSplit {
+  merchant_id: string;
+  share_cents: number;
+  fee_bps: number;
+}
+
+export function computePlatformSplits(grossCents: number, merchants: readonly MerchantShareInput[], feeBps = 500): ComputedSplit[] {
+  if (grossCents <= 0 || merchants.length === 0) return [];
+  let allocated = 0;
+  return merchants.map((m, idx) => {
+    const netBps = Math.max(0, m.bps - Math.floor((feeBps * m.bps) / 10_000));
+    const isLast = idx === merchants.length - 1;
+    const share = isLast
+      ? Math.max(0, Math.floor((grossCents * (10_000 - feeBps)) / 10_000) - allocated)
+      : Math.floor((grossCents * netBps) / 10_000);
+    allocated += share;
+    return { merchant_id: m.merchant_id, share_cents: share, fee_bps: feeBps };
+  });
+}
+
+export function isValidWebhookReplayWindow(hookTs: number, nowTs: number, expId: string, actId: string, maxDrift = 300_000): boolean {
+  if (!expId || expId !== actId) return false;
+  return Math.abs(nowTs - hookTs) <= maxDrift;
+}
diff --git a/examples/escrow-system/resources/stripe.ts b/examples/escrow-system/resources/stripe.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/resources/stripe.ts
@@ -0,0 +1,56 @@
+import { resource, s } from "@capcli/sdk";
+
+export default resource("stripe")
+  .http({
+    baseUrlRef: "endpoint://stripe_api",
+    auth: { type: "bearer", vaultRef: "vault://stripe_sk" },
+    rateLimit: { callsPerMin: 300, callsPerMonth: 500_000 },
+  })
+  .openapiLock({
+    specSha256: "7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3",
+    ops: ["create_intent", "capture", "refund"],
+  })
+  .operations({
+    create_intent: {
+      method: "POST",
+      path: "/payment_intents",
+      delivery: "at_most_once",
+      idempotencyHeader: "Idempotency-Key",
+      req: s.object({ amount: s.int(), currency: s.literal("USD") }),
+      res: s.object({ id: s.string(), client_secret: s.string().secret() }),
+      simMock: { id: "pi_sim_100", client_secret: "sk_test_sim_secret" },
+    },
+    capture: {
+      method: "POST",
+      path: "/payment_intents/:id/capture",
+      delivery: "idempotent",
+      req: s.object({ id: s.string(), amount_to_capture: s.int() }),
+      res: s.object({ id: s.string(), status: s.string() }),
+      simMock: { id: "pi_sim_100", status: "succeeded" },
+    },
+    refund: {
+      method: "POST",
+      path: "/refunds",
+      delivery: "at_most_once",
+      idempotencyHeader: "Idempotency-Key",
+      req: s.object({ payment_intent: s.string() }),
+      res: s.object({ id: s.string(), status: s.string() }),
+      simMock: { id: "re_sim_100", status: "succeeded" },
+    },
+  })
+  .webhook({
+    signatureHeader: "stripe-signature",
+    scheme: "stripe_v1",
+    vaultRef: ["vault://stripe_whsec", "vault://stripe_whsec_next"],
+    toleranceSeconds: 300,
+    target: "escrow_order.stripe_webhook_captured",
+    scopeKeyFrom: "$.data.object.metadata.scope_key",
+    partitionKeyFrom: "$.data.object.metadata.order_id",
+    payloadMap: {
+      order_id: "$.data.object.metadata.order_id",
+      psp_intent_id: "$.data.object.id",
+      captured_cents: "$.data.object.amount_received",
+      webhook_ts: "$.created",
+    },
+  })
+  .build();
diff --git a/examples/escrow-system/resources/slack.ts b/examples/escrow-system/resources/slack.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/resources/slack.ts
@@ -0,0 +1,19 @@
+import { resource, s } from "@capcli/sdk";
+
+export default resource("slack")
+  .http({
+    baseUrlRef: "endpoint://slack_api",
+    auth: { type: "bearer", vaultRef: "vault://slack_bot_token" },
+    rateLimit: { callsPerMin: 60, callsPerMonth: 50_000 },
+  })
+  .operations({
+    post_message: {
+      method: "POST",
+      path: "/chat.postMessage",
+      delivery: "idempotent",
+      req: s.object({ channel: s.string(), text: s.string() }),
+      res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
+      simMock: { ok: true, ts: "1700000000.000100" },
+    },
+  })
+  .build();
diff --git a/examples/escrow-system/views/buyer_risk_profile.sql b/examples/escrow-system/views/buyer_risk_profile.sql
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/views/buyer_risk_profile.sql
@@ -0,0 +1,18 @@
+-- @cell buyer_profile
+-- @key account_id
+-- @optional account_id
+-- @fence-cols blocked,manual_review
+SELECT
+  partition_key AS account_id,
+  CAST(json_extract(json_state, '$.blocked') AS INTEGER) AS blocked,
+  CAST(json_extract(json_state, '$.manual_review') AS INTEGER) AS manual_review,
+  json_extract(json_state, '$.tier') AS tier,
+  state_epoch AS row_epoch
+FROM cells
+WHERE cell_type = 'buyer_profile'
+  AND deleted_at IS NULL
+  AND (:scope_key = '*' OR scope_key = :scope_key)
+  AND (:account_id IS NULL OR :account_id = '*' OR partition_key = :account_id)
+  AND (:cursor IS NULL OR partition_key > :cursor)
+ORDER BY account_id ASC
+LIMIT :limit;
diff --git a/examples/escrow-system/views/escrow_queue.sql b/examples/escrow-system/views/escrow_queue.sql
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/views/escrow_queue.sql
@@ -0,0 +1,27 @@
+-- @cell escrow_order
+-- @key order_id
+-- @priority risk_rank
+-- @optional status_filter
+SELECT
+  partition_key AS order_id,
+  CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
+  json_extract(json_state, '$.status') AS status,
+  json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
+  CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
+  state_epoch AS row_epoch
+FROM cells
+WHERE cell_type = 'escrow_order'
+  AND deleted_at IS NULL
+  AND (:scope_key = '*' OR scope_key = :scope_key)
+  AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
+  AND (
+    :cursor_priority IS NULL
+    OR :cursor IS NULL
+    OR (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) < :cursor_priority
+    OR (
+      (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) = :cursor_priority
+      AND partition_key > :cursor
+    )
+  )
+ORDER BY risk_rank DESC, order_id ASC
+LIMIT :limit;
diff --git a/examples/escrow-system/cells/buyer_profile.ts b/examples/escrow-system/cells/buyer_profile.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/buyer_profile.ts
@@ -0,0 +1,34 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("buyer_profile")
+  .doc("Buyer risk posture & manual-review flags keyed by account_id")
+  .partitioned("account_id")
+  .state(
+    s.object({
+      account_id: s.string(),
+      blocked: s.boolean().index().doc("Hard block prevents new escrow creation"),
+      manual_review: s.boolean().index().doc("Forces steward approval before capture"),
+      tier: s.enum(["standard", "vip"]),
+    }),
+  )
+  .rights([])
+  .messages({
+    upsert: {
+      schema: s.object({ account_id: s.string(), blocked: s.boolean(), manual_review: s.boolean(), tier: s.enum(["standard", "vip"]) }),
+      requireClean: true,
+    },
+  })
+  .handlers({
+    upsert: ({ payload, ctx }) => [ctx.mutate({ ...payload })],
+  })
+  .fixtures((f) => [
+    f.turn({
+      name: "buyer_flagged_review",
+      golden: true,
+      state: null,
+      message: "upsert",
+      payload: { account_id: "acct_vip_1", blocked: false, manual_review: true, tier: "vip" },
+      expectEffects: [{ kind: "Mutate" }],
+    }),
+  ])
+  .build();
diff --git a/examples/escrow-system/cells/ledger.ts b/examples/escrow-system/cells/ledger.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/ledger.ts
@@ -0,0 +1,59 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("ledger")
+  .doc("Double-entry escrow fund reservation actor keyed by order_id")
+  .partitioned("order_id")
+  .state(
+    s.object({
+      status: s.enum(["open", "reserved", "committed", "released"]).index(),
+      amount_cents: s.int().doc("Reserved funds in USD cents"),
+      hold_id: s.string().nullable(),
+    }),
+  )
+  .rights(["send:escrow_order.ledger_reserved"])
+  .messages({
+    reserve: {
+      schema: s.object({ order_id: s.string(), amount_cents: s.int() }),
+      requireClean: true,
+      transitions: [["null", "reserved"], ["open", "reserved"], ["open", "open"]],
+    },
+    commit: {
+      schema: s.object({ order_id: s.string(), settled_cents: s.int() }),
+      requireClean: true,
+      transitions: [["reserved", "committed"]],
+    },
+    release: {
+      schema: s.object({ order_id: s.string() }),
+      requireClean: true,
+      transitions: [["reserved", "released"]],
+    },
+  })
+  .handlers({
+    reserve: ({ state, payload, ctx }) => {
+      if (payload.amount_cents <= 0 || (state && state.status !== "open")) {
+        return [ctx.send("escrow_order.ledger_reserved", { hold_id: "", ok: false }, { partitionKey: payload.order_id })];
+      }
+      const holdId = ctx.uuid();
+      return [
+        ctx.mutate({ status: "reserved", amount_cents: payload.amount_cents, hold_id: holdId }),
+        ctx.send("escrow_order.ledger_reserved", { hold_id: holdId, ok: true }, { partitionKey: payload.order_id }),
+      ];
+    },
+    commit: ({ state, payload, ctx }) => {
+      if (!state || state.status !== "reserved") return [ctx.fail("ledger_not_reserved")];
+      return [ctx.mutate({ status: "committed", amount_cents: payload.settled_cents, hold_id: state.hold_id })];
+    },
+    release: ({ state, ctx }) =>
+      !state || state.status === "committed" ? [] : [ctx.mutate({ status: "released", amount_cents: 0, hold_id: state.hold_id })],
+  })
+  .fixtures((f) => [
+    f.turn({
+      name: "reserve_happy_path",
+      golden: true,
+      state: null,
+      message: "reserve",
+      payload: { order_id: "ord_1", amount_cents: 5000 },
+      expectEffects: [{ kind: "Mutate" }, { kind: "Send", target: "escrow_order:ord_1.ledger_reserved" }],
+    }),
+  ])
+  .build();
diff --git a/examples/escrow-system/cells/notify.ts b/examples/escrow-system/cells/notify.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/notify.ts
@@ -0,0 +1,34 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("notify")
+  .doc("Stateless alert dispatcher routing operational notices to Slack")
+  .stateless()
+  .rights(["io:slack.post_message"])
+  .messages({ slack_ack: { schema: s.ioReply("slack", "post_message"), requireClean: true } })
+  .handlers({
+    slack_ack: ({ payload, ctx }) => (!payload.ok || !payload.data?.ok ? [ctx.fail(payload.error_code ?? "slack_post_failed")] : []),
+  })
+  .subscribes({
+    "topic.escrow_event": {
+      schema: s.object({ account_id: s.string(), kind: s.string(), gate_id: s.string().optional() }),
+      requireClean: true,
+      handle: ({ payload, ctx }) => {
+        const channel = payload.kind === "steward_approval_needed" ? "#ops-approvals" : "#escrow-events";
+        const text = payload.gate_id
+          ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
+          : `[${payload.kind}] acct=${payload.account_id}`;
+        return [ctx.io("slack", "post_message", { channel, text }, ctx.self("slack_ack"))];
+      },
+    },
+  })
+  .fixtures((f) => [
+    f.turn({
+      name: "approval_notice_emits_io",
+      golden: true,
+      state: null,
+      message: "topic.escrow_event",
+      payload: { account_id: "acct_1", kind: "steward_approval_needed", gate_id: "g_1" },
+      expectEffects: [{ kind: "Io" }],
+    }),
+  ])
+  .build();
diff --git a/examples/escrow-system/cells/risk_policy.ts b/examples/escrow-system/cells/risk_policy.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/risk_policy.ts
@@ -0,0 +1,30 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("risk_policy")
+  .doc("Per-scope singleton approval threshold override with tombstone reset")
+  .singleton()
+  .rights([])
+  .state(s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }))
+  .messages({
+    configure: {
+      schema: s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }),
+      requireClean: true,
+      requireRight: "approve:escrow.policy",
+    },
+    reset: { schema: s.object({}), requireClean: true, requireRight: "approve:escrow.policy" },
+  })
+  .handlers({
+    configure: ({ payload, ctx }) => [ctx.mutate({ ...payload })],
+    reset: ({ state, ctx }) => (state ? [ctx.delete()] : []),
+  })
+  .fixtures((f) => [
+    f.turn({
+      name: "singleton_configure_and_delete",
+      golden: false,
+      state: { high_value_cents: 50_000, freeze_captures: true },
+      message: "reset",
+      payload: {},
+      expectEffects: [{ kind: "Mutate" }],
+    }),
+  ])
+  .build();
diff --git a/examples/escrow-system/cells/legacy_fee_calc.ts b/examples/escrow-system/cells/legacy_fee_calc.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/legacy_fee_calc.ts
@@ -0,0 +1,11 @@
+import { cell, s } from "@capcli/sdk";
+
+export const { manifest, handle, fixtures } = cell("legacy_fee_calc")
+  .doc("Retired pre-v1 fee helper preserved solely for journal lineage")
+  .stateless()
+  .retired()
+  .rights([])
+  .messages({ noop: { schema: s.object({}), requireClean: true } })
+  .handlers({ noop: () => [] })
+  .fixtures(() => [])
+  .build();
```



Part 1/2 did **not** truncate—all 15 files (`CODEOWNERS`, configs, `lib/`, `resources/`, `views/`, and the 5 single-file `cells/`) landed intact and `git apply`-ready. The earlier single-block patch was the one that cut off mid-file.

Here is **Part 2/2** (`cells/escrow_order/`, `scenarios/escrow_e2e.ts`, and `e2e.sh`). Apply both patches sequentially with `git apply`.

```diff
diff --git a/examples/escrow-system/cells/escrow_order/src/schemas.ts b/examples/escrow-system/cells/escrow_order/src/schemas.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/src/schemas.ts
@@ -0,0 +1,56 @@
+import { s } from "@capcli/sdk";
+
+export const escrowStateSchema = s.object({
+  status: s.enum(["awaiting_payment", "reserved", "awaiting_approval", "webhook_received", "captured", "disputed", "failed"]).index(),
+  buyer: s.object({
+    account_id: s.ref("buyer_profile").doc("Foreign key to buyer_profile.partition_key"),
+    email: s.string().pii(),
+    tax_ref: s.string().secret(),
+  }),
+  escrow: s.nullable(
+    s.object({
+      psp_intent_id: s.string().index(),
+      currency: s.literal("USD"),
+      gross_cents: s.int().doc("Pre-fee order total in USD cents"),
+      splits: s.array(s.object({ merchant_id: s.string(), share_cents: s.int(), fee_bps: s.int(), settled_at: s.int().optional() })),
+      receipt_blob: s.string().nullable(),
+    }),
+  ),
+  approval_gate: s.nullable(s.object({ gate_id: s.string().index(), reason: s.enum(["high_value", "risk_flag"]) })),
+  meta: s.object({ last_corr_id: s.string().noise(), turn_seq: s.int().volatile() }),
+});
+
+export const escrowStateV1Schema = s.object({
+  status: s.enum(["awaiting_payment", "reserved", "captured", "disputed", "failed"]),
+  buyer_id: s.string(),
+  buyer_email: s.string().pii(),
+});
+
+export const checkoutSubmittedSchema = s.object({
+  order_id: s.string(),
+  buyer_account_id: s.ref("buyer_profile"),
+  buyer_email: s.string().pii(),
+  buyer_tax_ref: s.string().secret(),
+  gross_cents: s.int(),
+  merchants: s.array(s.object({ merchant_id: s.string(), bps: s.int() })),
+  invoice_pdf_blob: s.string().nullable(),
+});
+
+export const checkoutSubmittedV1Schema = s.object({ order_id: s.string(), buyer_id: s.string(), gross_cents: s.int() });
+export const ledgerReservedSchema = s.object({ hold_id: s.string(), ok: s.boolean() });
+export const stripeIntentReadySchema = s.ioReply("stripe", "create_intent");
+export const stewardApprovedSchema = s.object({
+  gate_id: s.string(),
+  decision: s.enum(["approve", "reject"]),
+  note: s.string().optional(),
+});
+export const stripeCapturedSchema = s.ioReply("stripe", "capture");
+export const stripeWebhookCapturedSchema = s.object({
+  order_id: s.string(),
+  psp_intent_id: s.string(),
+  captured_cents: s.int(),
+  webhook_ts: s.int(),
+});
+export const reconcileWebhookSchema = s.object({ psp_intent_id: s.string(), decision: s.enum(["commit", "release"]) });
+export const stripeRefundedSchema = s.ioReply("stripe", "refund");
+export const sagaTimeoutSchema = s.object({ phase: s.enum(["reserve", "intent", "approval", "capture"]) });
diff --git a/examples/escrow-system/cells/escrow_order/src/logic.ts b/examples/escrow-system/cells/escrow_order/src/logic.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/src/logic.ts
@@ -0,0 +1,112 @@
+import { computePlatformSplits } from "../../../lib/escrow_math";
+
+export interface SplitEntry {
+  merchant_id: string;
+  share_cents: number;
+  fee_bps: number;
+  settled_at?: number;
+}
+
+export interface EscrowDetails {
+  psp_intent_id: string;
+  currency: "USD";
+  gross_cents: number;
+  splits: SplitEntry[];
+  receipt_blob: string | null;
+}
+
+export interface EscrowOrderState {
+  status: "awaiting_payment" | "reserved" | "awaiting_approval" | "webhook_received" | "captured" | "disputed" | "failed";
+  buyer: { account_id: string; email: string; tax_ref: string };
+  escrow: EscrowDetails | null;
+  approval_gate: { gate_id: string; reason: "high_value" | "risk_flag" } | null;
+  meta: { last_corr_id: string; turn_seq: number };
+}
+
+export function upcastV1State(old: {
+  status: "awaiting_payment" | "reserved" | "captured" | "disputed" | "failed";
+  buyer_id: string;
+  buyer_email: string;
+}): EscrowOrderState {
+  return {
+    status: old.status,
+    buyer: { account_id: old.buyer_id, email: old.buyer_email, tax_ref: "LEGACY" },
+    escrow: null,
+    approval_gate: null,
+    meta: { last_corr_id: "migrated_v1", turn_seq: 0 },
+  };
+}
+
+export function upcastV1Checkout(old: { order_id: string; buyer_id: string; gross_cents: number }): {
+  order_id: string;
+  buyer_account_id: string;
+  buyer_email: string;
+  buyer_tax_ref: string;
+  gross_cents: number;
+  merchants: { merchant_id: string; bps: number }[];
+  invoice_pdf_blob: null;
+} {
+  return {
+    order_id: old.order_id,
+    buyer_account_id: old.buyer_id,
+    buyer_email: "legacy@invalid",
+    buyer_tax_ref: "LEGACY",
+    gross_cents: old.gross_cents,
+    merchants: [{ merchant_id: "default", bps: 10_000 }],
+    invoice_pdf_blob: null,
+  };
+}
+
+export function buildInitialEscrowState(
+  p: {
+    buyer_account_id: string;
+    buyer_email: string;
+    buyer_tax_ref: string;
+    gross_cents: number;
+    merchants: readonly { merchant_id: string; bps: number }[];
+    invoice_pdf_blob: string | null;
+  },
+  corrId: string,
+): EscrowOrderState {
+  return {
+    status: "awaiting_payment",
+    buyer: { account_id: p.buyer_account_id, email: p.buyer_email, tax_ref: p.buyer_tax_ref },
+    escrow: {
+      psp_intent_id: "",
+      currency: "USD",
+      gross_cents: p.gross_cents,
+      splits: computePlatformSplits(p.gross_cents, p.merchants),
+      receipt_blob: p.invoice_pdf_blob,
+    },
+    approval_gate: null,
+    meta: { last_corr_id: corrId, turn_seq: 1 },
+  };
+}
+
+export function withCapturedSplits(state: EscrowOrderState, escrow: EscrowDetails, settledAt: number): EscrowOrderState {
+  return {
+    ...state,
+    status: "captured",
+    escrow: { ...escrow, splits: escrow.splits.map((sp) => ({ ...sp, settled_at: settledAt })) },
+    meta: { ...state.meta, turn_seq: state.meta.turn_seq + 1 },
+  };
+}
+
+export function nextTurnMeta(state: EscrowOrderState): { last_corr_id: string; turn_seq: number } {
+  return { ...state.meta, turn_seq: state.meta.turn_seq + 1 };
+}
+
+export function sagaTimeoutOpts<TReply, TTimeout>(
+  replyTo: TReply,
+  onTimeout: TTimeout,
+  phase: "reserve" | "intent" | "approval" | "capture",
+  timeoutMs = 20_000,
+): {
+  replyTo: TReply;
+  timeoutSlot: "saga";
+  timeoutMs: number;
+  onTimeout: TTimeout;
+  timeoutPayload: { phase: "reserve" | "intent" | "approval" | "capture" };
+} {
+  return { replyTo, timeoutSlot: "saga", timeoutMs, onTimeout, timeoutPayload: { phase } };
+}
diff --git a/examples/escrow-system/cells/escrow_order/fixtures/turns.ts b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/fixtures/turns.ts
@@ -0,0 +1,42 @@
+export const highValueApprovalFixture = {
+  name: "high_value_parks_at_approval_gate",
+  golden: true,
+  state: {
+    status: "reserved" as const,
+    buyer: { account_id: "acct_9", email: "a@b.com", tax_ref: "TX-1" },
+    escrow: {
+      psp_intent_id: "",
+      currency: "USD" as const,
+      gross_cents: 150_000,
+      splits: [{ merchant_id: "m_1", share_cents: 142_500, fee_bps: 500 }],
+      receipt_blob: null,
+    },
+    approval_gate: null,
+    meta: { last_corr_id: "corr_1", turn_seq: 2 },
+  },
+  message: "stripe_intent_ready" as const,
+  payload: { ok: true, data: { id: "pi_999", client_secret: "sk_test_999" } },
+  prefetched: { risk: { items: [] } },
+  expectEffects: [
+    { kind: "Mutate" as const },
+    { kind: "Send" as const, target: "topic.escrow_event" },
+    { kind: "Cancel" as const },
+    { kind: "Send" as const },
+  ],
+};
+
+export const v1CheckoutFixture = {
+  name: "v1_checkout_upcasts_to_v2",
+  golden: true,
+  schemaVer: 1,
+  state: null,
+  message: "checkout_submitted" as const,
+  payload: { order_id: "ord_v1", buyer_id: "acct_1", gross_cents: 10_000 },
+  prefetched: { risk: { items: [] } },
+  expectEffects: [
+    { kind: "Mutate" as const },
+    { kind: "Send" as const, target: "ledger.reserve" },
+    { kind: "Cancel" as const },
+    { kind: "Send" as const },
+  ],
+};
diff --git a/examples/escrow-system/cells/escrow_order/index.ts b/examples/escrow-system/cells/escrow_order/index.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/cells/escrow_order/index.ts
@@ -0,0 +1,233 @@
+import { cell, s } from "@capcli/sdk";
+import { isValidWebhookReplayWindow } from "../../lib/escrow_math";
+import { highValueApprovalFixture, v1CheckoutFixture } from "./fixtures/turns";
+import {
+  buildInitialEscrowState,
+  nextTurnMeta,
+  sagaTimeoutOpts,
+  upcastV1Checkout,
+  upcastV1State,
+  withCapturedSplits,
+} from "./src/logic";
+import {
+  checkoutSubmittedSchema,
+  checkoutSubmittedV1Schema,
+  escrowStateSchema,
+  escrowStateV1Schema,
+  ledgerReservedSchema,
+  reconcileWebhookSchema,
+  sagaTimeoutSchema,
+  stewardApprovedSchema,
+  stripeCapturedSchema,
+  stripeIntentReadySchema,
+  stripeRefundedSchema,
+  stripeWebhookCapturedSchema,
+} from "./src/schemas";
+
+export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell("escrow_order")
+  .doc("Durable multi-step escrow order saga with human high-value gate")
+  .partitioned("order_id", { lifecycle: "ephemeral", ttlMs: 90 * 86_400_000 })
+  .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: "pause" })
+  .state(escrowStateSchema, (st) => st.index(["status", "buyer.account_id"]).upcast(1, escrowStateV1Schema, upcastV1State))
+  .rights([
+    "io:stripe.create_intent",
+    "io:stripe.capture",
+    "io:stripe.refund",
+    "send:ledger.reserve",
+    "send:ledger.commit",
+    "send:ledger.release",
+    "send:topic.escrow_event",
+  ])
+  .messages({
+    checkout_submitted: {
+      schema: checkoutSubmittedSchema,
+      prefetch: { risk: ["buyer_risk_profile", (p) => ({ account_id: p.buyer_account_id })] },
+      requireClean: true,
+      transitions: [["null", "awaiting_payment"]],
+      upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout),
+    },
+    ledger_reserved: {
+      schema: ledgerReservedSchema,
+      requireClean: true,
+      transitions: [["awaiting_payment", "reserved"], ["awaiting_payment", "failed"]],
+    },
+    stripe_intent_ready: {
+      schema: stripeIntentReadySchema,
+      prefetch: { risk: ["buyer_risk_profile", (_p, state) => ({ account_id: state?.buyer.account_id ?? "*" })] },
+      requireClean: true,
+      transitions: [["reserved", "awaiting_approval"], ["reserved", "reserved"], ["reserved", "failed"]],
+    },
+    steward_approved: {
+      schema: stewardApprovedSchema,
+      requireClean: true,
+      requireRight: "approve:escrow.high_value",
+      transitions: [["awaiting_approval", "reserved"], ["awaiting_approval", "failed"]],
+    },
+    stripe_captured: {
+      schema: stripeCapturedSchema,
+      requireClean: true,
+      transitions: [["reserved", "captured"], ["reserved", "failed"], ["webhook_received", "webhook_received"]],
+    },
+    stripe_webhook_captured: {
+      schema: stripeWebhookCapturedSchema,
+      requireClean: false,
+      transitions: [["reserved", "webhook_received"]],
+    },
+    reconcile_webhook: {
+      schema: reconcileWebhookSchema,
+      requireClean: true,
+      transitions: [["webhook_received", "captured"], ["webhook_received", "failed"]],
+    },
+    stripe_refunded: { schema: stripeRefundedSchema, requireClean: true, transitions: [] },
+    saga_timeout: {
+      schema: sagaTimeoutSchema,
+      requireClean: true,
+      transitions: [["awaiting_payment", "failed"], ["reserved", "failed"], ["awaiting_approval", "failed"]],
+    },
+  })
+  .handlers({
+    checkout_submitted: ({ state, payload, views, ctx }) => {
+      if (state !== null) return [ctx.fail("duplicate_checkout_init")];
+      if (views.risk.items[0]?.blocked === 1) return [ctx.fail("buyer_risk_blocked")];
+      return [
+        ctx.mutate(buildInitialEscrowState(payload, ctx.corrId)),
+        ctx.awaitSend("ledger.reserve", { order_id: payload.order_id, amount_cents: payload.gross_cents }, {
+          ...sagaTimeoutOpts(ctx.self("ledger_reserved"), ctx.self("saga_timeout"), "reserve", 30_000),
+          precondition: { view_fence: views.risk.fence() },
+        }),
+      ];
+    },
+    ledger_reserved: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      if (!payload.ok) {
+        return [
+          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "reserve_rejected" }),
+        ];
+      }
+      const intentOpts = sagaTimeoutOpts(ctx.self("stripe_intent_ready"), ctx.self("saga_timeout"), "intent");
+      return [
+        ctx.mutate({ ...state, status: "reserved", meta: nextTurnMeta(state) }),
+        ctx.awaitIo("stripe", "create_intent", { amount: state.escrow.gross_cents, currency: "USD" }, intentOpts),
+      ];
+    },
+    stripe_intent_ready: ({ state, payload, views, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      const meta = nextTurnMeta(state);
+      if (!payload.ok || !payload.data?.id) {
+        return [ctx.mutate({ ...state, status: "failed", meta }), ctx.send("ledger.release", { order_id: ctx.partitionKey })];
+      }
+      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
+      const highValue = escrow.gross_cents >= 100_000;
+      const flagged = views.risk.items[0]?.manual_review === 1;
+      if (highValue || flagged) {
+        const gateId = ctx.uuid();
+        return [
+          ctx.mutate({
+            ...state,
+            status: "awaiting_approval",
+            escrow,
+            approval_gate: { gate_id: gateId, reason: highValue ? "high_value" : "risk_flag" },
+            meta,
+          }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "steward_approval_needed", gate_id: gateId }),
+          ctx.awaitTimeout("saga", 86_400_000, ctx.self("saga_timeout"), { phase: "approval" }),
+        ];
+      }
+      const captureOpts = sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture");
+      return [
+        ctx.mutate({ ...state, escrow, meta }),
+        ctx.awaitIo("stripe", "capture", { id: payload.data.id, amount_to_capture: escrow.gross_cents }, captureOpts),
+      ];
+    },
+    steward_approved: ({ state, payload, ctx }) => {
+      if (!state?.escrow || state.status !== "awaiting_approval" || !state.approval_gate) return [ctx.fail("invalid_approval_state")];
+      if (payload.gate_id !== state.approval_gate.gate_id) return [ctx.fail("gate_id_mismatch")];
+      const meta = nextTurnMeta(state);
+      if (payload.decision === "reject") {
+        return [
+          ctx.mutate({ ...state, status: "failed", approval_gate: null, meta }),
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+          ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "approval_rejected" }),
+        ];
+      }
+      return [
+        ctx.mutate({ ...state, status: "reserved", approval_gate: null, meta }),
+        ctx.awaitIo(
+          "stripe",
+          "capture",
+          { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents },
+          sagaTimeoutOpts(ctx.self("stripe_captured"), ctx.self("saga_timeout"), "capture"),
+        ),
+      ];
+    },
+    stripe_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("missing_escrow_state")];
+      if (state.status === "webhook_received") return [];
+      if (!payload.ok || payload.data?.status !== "succeeded") {
+        return [
+          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+        ];
+      }
+      return [
+        ctx.mutate(withCapturedSplits(state, state.escrow, ctx.ts)),
+        ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
+        ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "order_captured" }),
+      ];
+    },
+    stripe_webhook_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail("orphan_webhook")];
+      if (state.status !== "reserved") return [ctx.fail("invalid_webhook_state")];
+      if (
+        ctx.taint === "untrusted" &&
+        !isValidWebhookReplayWindow(payload.webhook_ts * 1000, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
+      ) {
+        return [ctx.fail("untrusted_webhook_mismatch")];
+      }
+      if (payload.captured_cents !== state.escrow.gross_cents) return [ctx.fail("webhook_amount_mismatch")];
+      return [ctx.mutate({ ...state, status: "webhook_received", approval_gate: null, meta: nextTurnMeta(state) })];
+    },
+    reconcile_webhook: ({ state, payload, ctx }) => {
+      if (!state?.escrow || state.status !== "webhook_received") return [ctx.fail("invalid_reconcile_state")];
+      if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail("intent_mismatch")];
+      if (payload.decision === "release") {
+        return [
+          ctx.mutate({ ...state, status: "failed", meta: nextTurnMeta(state) }),
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+        ];
+      }
+      return [
+        ctx.mutate(withCapturedSplits(state, state.escrow, ctx.ts)),
+        ctx.send("ledger.commit", { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
+        ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: "webhook_captured_committed" }),
+      ];
+    },
+    stripe_refunded: ({ payload, ctx }) => (!payload.ok ? [ctx.fail(payload.error_code ?? "stripe_refund_failed")] : []),
+    saga_timeout: ({ state, payload, ctx }) => {
+      if (!state || state.status === "captured" || state.status === "failed") return [];
+      return [
+        ctx.mutate({ ...state, status: "failed", approval_gate: null, meta: nextTurnMeta(state) }),
+        ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+        ctx.send("topic.escrow_event", { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
+      ];
+    },
+  })
+  .subscribes({
+    "topic.fraud_flagged": {
+      schema: s.object({}),
+      handle: ({ state, ctx }) => {
+        if (!state?.escrow || state.status === "failed") return [];
+        return [
+          ctx.cancelSelfCorr(state.meta.last_corr_id),
+          ctx.mutate({ ...state, status: "disputed", approval_gate: null, meta: nextTurnMeta(state) }),
+          state.escrow.psp_intent_id
+            ? ctx.io("stripe", "refund", { payment_intent: state.escrow.psp_intent_id }, ctx.self("stripe_refunded"))
+            : false,
+          ctx.send("ledger.release", { order_id: ctx.partitionKey }),
+        ];
+      },
+    },
+  })
+  .fixtures((f) => [f.turn(highValueApprovalFixture), f.turn(v1CheckoutFixture)])
+  .build();
diff --git a/examples/escrow-system/scenarios/escrow_e2e.ts b/examples/escrow-system/scenarios/escrow_e2e.ts
new file mode 100644
--- /dev/null
+++ b/examples/escrow-system/scenarios/escrow_e2e.ts
@@ -0,0 +1,96 @@
+import { scenario } from "@capcli/sdk";
+
+const checkoutOrder = (orderId: string, grossCents: number) => ({
+  order_id: orderId,
+  buyer_account_id: "acct_1",
+  buyer_email: "buyer@acme.test",
+  buyer_tax_ref: "TAX-99",
+  gross_cents: grossCents,
+  merchants: [{ merchant_id: "m_1", bps: 10_000 }],
+  invoice_pdf_blob: null,
+});
+
+export default scenario("escrow_lifecycle_full")
+  .scope("tenant_acme")
+  .run((t) => {
+    t.emit("buyer_profile:acct_1.upsert", {
+      account_id: "acct_1",
+      blocked: false,
+      manual_review: false,
+      tier: "standard",
+    });
+
+    t.mockIo("slack", "post_message", { ok: true, ts: "1700000000.1" });
+
+    t.emit("escrow_order:ord_low.checkout_submitted", checkoutOrder("ord_low", 25_000));
+    t.drain();
+    t.assertCell("escrow_order", "ord_low", (st) => st?.status === "captured");
+    t.assertCell("ledger", "ord_low", (st) => st?.status === "committed" && st.amount_cents === 25_000);
+
+    t.emit("escrow_order:ord_high.checkout_submitted", checkoutOrder("ord_high", 150_000));
+    t.drain();
+    t.assertCell("escrow_order", "ord_high", (st) => st?.status === "awaiting_approval");
+    t.advanceClockMs(86_400_001);
+    t.drain();
+    t.assertCell("escrow_order", "ord_high", (st) => st?.status === "failed");
+    t.assertCell("ledger", "ord_high", (st) => st?.status === "released" && st.amount_cents === 0);
+
+    t.mockIoSequence("stripe", "capture", [
+      { status: 429, headers: { "retry-after": "5" } },
+      { status: 200, body: { id: "pi_sim_100", status: "succeeded" } },
+    ]);
+    t.emit("escrow_order:ord_429.checkout_submitted", checkoutOrder("ord_429", 18_000));
+    t.drain();
+    t.assertCell("escrow_order", "ord_429", (st) => st?.status === "reserved");
+    t.advanceClockMs(5_001);
+    t.drain();
+    t.assertCell("escrow_order", "ord_429", (st) => st?.status === "captured");
+
+    t.mockIoFault("stripe", "create_intent", { kind: "timeout_post_egress" });
+    t.emit("escrow_order:ord_amb.checkout_submitted", checkoutOrder("ord_amb", 19_000));
+    t.drain();
+    t.advanceClockMs(30_000);
+    t.drain();
+    t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "reserved");
+    t.reconcileIo("stripe", "create_intent", "ok", { id: "pi_amb_1", client_secret: "sk_test_amb" });
+    t.drain();
+    t.assertCell("escrow_order", "ord_amb", (st) => st?.status === "captured");
+
+    t.mockIo("stripe", "create_intent", { id: "pi_wh_1", client_secret: "sk_test_wh" });
+    t.emit("escrow_order:ord_wh.checkout_submitted", checkoutOrder("ord_wh", 12_000));
+    t.drain({ holdIo: [["stripe", "capture"]] });
+    t.injectWebhook("stripe", {
+      created: Math.floor(t.nowMs() / 1000),
+      data: {
+        object: {
+          id: "pi_wh_1",
+          amount_received: 12_000,
+          metadata: { scope_key: "tenant_acme", order_id: "ord_wh" },
+        },
+      },
+    });
+    t.drain();
+    t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "webhook_received");
+    t.assertDenied(
+      () => t.emitUntrusted("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" }),
+      "E_TAINT_REJECTED",
+    );
+    t.emit("escrow_order:ord_wh.reconcile_webhook", { psp_intent_id: "pi_wh_1", decision: "commit" });
+    t.drain();
+    t.assertCell("escrow_order", "ord_wh", (st) => st?.status === "captured");
+
+    t.emit("risk_policy.configure", { high_value_cents: 50_000, freeze_captures: false });
+    t.drain();
+    t.assertCell("risk_policy", "_singleton", (st) => st?.high_value_cents === 50_000);
+    t.emit("risk_policy.reset", {});
+    t.drain();
+    t.assertCell("risk_policy", "_singleton", (st) => st === null);
+
+    const acmeQueue = t.query("escrow_queue", { limit: 10 });
+    t.assert(acmeQueue.items.length >= 4, "expected tenant_acme orders");
+    t.asScope("tenant_other", (other) => {
+      const foreignRows = other.query("buyer_risk_profile", { account_id: "*", limit: 10 });
+      const foreignQueue = other.query("escrow_queue", { limit: 10 });
+      t.assert(foreignRows.items.length === 0 && foreignQueue.items.length === 0, "cross-tenant view leak");
+    });
+  });
diff --git a/examples/escrow-system/e2e.sh b/examples/escrow-system/e2e.sh
new file mode 100755
--- /dev/null
+++ b/examples/escrow-system/e2e.sh
@@ -0,0 +1,130 @@
+#!/usr/bin/env sh
+set -eu
+SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
+REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
+BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
+test -x "$BIN"
+WORK=$(mktemp -d)
+SEED_WORK=$(mktemp -d)
+DAEMON_PID=""
+cleanup() {
+  if [ -n "$DAEMON_PID" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
+    "$BIN" down >/dev/null 2>&1 || kill "$DAEMON_PID" >/dev/null 2>&1 || true
+    wait "$DAEMON_PID" 2>/dev/null || true
+  fi
+  rm -rf "$WORK" "$SEED_WORK"
+}
+trap cleanup EXIT INT TERM
+expect_rc() {
+  WANT_RC=$1
+  WANT_CODE=$2
+  shift 2
+  set +e
+  OUT=$("$@" 2>&1)
+  GOT_RC=$?
+  set -e
+  test "$GOT_RC" -eq "$WANT_RC"
+  bun -e 'const e=JSON.parse(process.argv[1]); if(e.diagnostic?.code!==process.argv[2]) process.exit(1);' "$OUT" "$WANT_CODE"
+}
+wait_up() {
+  I=0
+  until "$BIN" status --json 2>/dev/null | bun -e 'const s=JSON.parse(await Bun.stdin.text()); if(!s.data?.can_invoke_now) process.exit(1);'; do
+    I=$((I + 1))
+    test "$I" -lt 50
+    sleep 0.1
+  done
+}
+(cd "$SEED_WORK" && "$BIN" init --seed >/dev/null && "$BIN" verify >/dev/null)
+cp -R "$SCRIPT_DIR/lib" "$SCRIPT_DIR/resources" "$SCRIPT_DIR/views" "$SCRIPT_DIR/cells" "$SCRIPT_DIR/scenarios" "$WORK/"
+cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$WORK/"
+cd "$WORK"
+STATE_DIR=${CAPCLI_STATE_DIR:-$WORK/.capcli}
+printf '%%PDF-1.4\n%%mock\n' > invoice_900.pdf
+"$BIN" init --env sim >/dev/null
+cp "$SCRIPT_DIR/instance.json" "$STATE_DIR/private/instance.json"
+"$BIN" init --refresh-surface >/dev/null
+"$BIN" init worktree --slice escrow_order >/dev/null
+expect_rc 6 E_NEEDS_INPUT "$BIN" permit secret set vault://stripe_sk --json
+printf 'sk_live_xxx' | "$BIN" permit secret set vault://stripe_sk >/dev/null
+export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
+export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
+"$BIN" permit secret reload >/dev/null
+GRANT_JSON=$("$BIN" permit grant --principal agent --scope-key tenant_acme --budget 500 --rights "send:escrow_order.*,send:buyer_profile.*,send:ledger.commit,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile,view:escrow_queue,view:diagnostic_trace,view:primitive_failures,view:primitive_cost" --json)
+AGT_PERMIT=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.permit_id)' "$GRANT_JSON")
+AGT_TOKEN=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.token)' "$GRANT_JSON")
+"$BIN" permit grant --principal service --taint untrusted --scope-key '*' --webhook stripe --rights "send:escrow_order.stripe_webhook_captured" --json >/dev/null
+"$BIN" permit list --json >/dev/null
+"$BIN" permit inspect "$AGT_PERMIT" --json >/dev/null
+"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up.log 2>&1 &
+DAEMON_PID=$!
+wait_up
+expect_rc 3 E_ENV_MISMATCH "$BIN" status --env prod --json
+export CAPCLI_PERMIT="$AGT_TOKEN"
+"$BIN" status --json | bun -e 'const b=await Bun.stdin.bytes(); if(b.byteLength>16384) process.exit(1); const e=JSON.parse(new TextDecoder().decode(b)); if(!e.data?.can_invoke_now) process.exit(1);'
+test "$("$BIN" status | wc -c)" -le 800
+test "$("$BIN" status --caps | wc -c)" -le 600
+"$BIN" status --drift --json >/dev/null
+"$BIN" emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' --corr corr_probe_1 --intent "probe stripe intent" >/dev/null
+"$BIN" query subsequences --json >/dev/null
+"$BIN" verify --contracts-only >/dev/null
+"$BIN" verify --fast --slice escrow_order >/dev/null
+"$BIN" verify --slice escrow_order >/dev/null
+"$BIN" verify --bundle-out "$WORK/dist-bundle" >/dev/null
+"$BIN" init scaffold --from-corr corr_probe_1 --to-mock >/dev/null
+"$BIN" init scaffold --from-corr corr_probe_1 --to-fixture >/dev/null
+expect_rc 6 E_APPROVAL_REQUIRED "$BIN" apply --env sim --intent "cutover v2 escrow saga" --json
+PEND_ID=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.pending_id)' "$OUT")
+unset CAPCLI_PERMIT
+"$BIN" status --attention >/dev/null
+"$BIN" apply --stage --intent "stage v2 escrow saga" --json >/dev/null
+"$BIN" apply --approve "$PEND_ID" --json >/dev/null
+export CAPCLI_PERMIT="$AGT_TOKEN"
+BLOB_JSON=$("$BIN" data blob put ./invoice_900.pdf --mime application/pdf --json)
+BLOB_SHA=$(bun -e 'console.log(JSON.parse(process.argv[1]).data.sha256)' "$BLOB_JSON")
+"$BIN" emit buyer_profile:acct_1.upsert '{"account_id":"acct_1","blocked":false,"manual_review":false,"tier":"vip"}' --wait >/dev/null
+"$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":"@blob:./invoice_900.pdf"}' --dedup-key ck_900 --corr corr_900 --wait >/dev/null
+DEDUP_JSON=$("$BIN" emit escrow_order:ord_900.checkout_submitted '{"order_id":"ord_900","buyer_account_id":"acct_1","buyer_email":"alice@acme.io","buyer_tax_ref":"TX-900","gross_cents":150000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --dedup-key ck_900 --json)
+bun -e 'const e=JSON.parse(process.argv[1]); if(e.exit_code!==0||e.state_modified!==false) process.exit(1);' "$DEDUP_JSON"
+"$BIN" inspect corr_900 --json >/dev/null
+"$BIN" inspect pending_applies --json >/dev/null
+"$BIN" inspect resource:stripe --json >/dev/null
+"$BIN" inspect view:buyer_risk_profile --json >/dev/null
+"$BIN" query overview --json >/dev/null
+"$BIN" query diagnostic_trace '{"corr_id":"corr_900"}' --json >/dev/null
+"$BIN" query primitive_failures --json >/dev/null
+"$BIN" query primitive_cost --json >/dev/null
+"$BIN" emit ledger:ord_dlq.commit '{"order_id":"ord_dlq","settled_cents":100}' --wait >/dev/null || true
+DLQ_SIG=$("$BIN" inspect dlq --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.items[0].id);')
+"$BIN" emit --replay-dlq "$DLQ_SIG" --dry-run >/dev/null
+"$BIN" emit --replay-dlq "$DLQ_SIG" --confirm >/dev/null
+GATE_ID=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state.approval_gate.gate_id);')
+EPOCH_PRE=$("$BIN" inspect escrow_order:ord_900 --json | bun -e 'const e=JSON.parse(await Bun.stdin.text()); console.log(e.data.state_epoch);')
+(unset CAPCLI_PERMIT && "$BIN" permit approve "$GATE_ID" --note "verified wire" --scope-key tenant_acme --wait >/dev/null)
+"$BIN" status --receipt >/dev/null
+expect_rc 2 E_STALE_FENCE "$BIN" emit escrow_order:ord_900.steward_approved "{\"gate_id\":\"$GATE_ID\",\"decision\":\"approve\"}" --expected-epoch "$EPOCH_PRE" --json
+"$BIN" query escrow_queue '{"limit":10}' --json >/dev/null
+COMPACT_VIEW=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --fields blocked,tier --budget 60)
+SYNC_TOKEN=$(bun -e 'console.log(process.argv[1].split("\n")[0].slice(1))' "$COMPACT_VIEW")
+POLL_OUT=$("$BIN" query buyer_risk_profile '{"account_id":"*"}' --since "$SYNC_TOKEN" --fields blocked,tier --budget 60)
+printf '%s\n' "$POLL_OUT" | grep -q '^='
+expect_rc 2 E_HIDDEN_TARGET "$BIN" emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9","buyer_email":"nine@acme.io","buyer_tax_ref":"TX-909","gross_cents":5000,"merchants":[{"merchant_id":"m_1","bps":10000}],"invoice_pdf_blob":null}' --if-state "$SYNC_TOKEN" --json
+expect_rc 2 E_SCOPE_DENIED "$BIN" query overview --scope-key tenant_other --json
+printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"%s","fields":["blocked","tier"],"budget":60}}}}\n' "$SYNC_TOKEN" | "$BIN" mcp | bun -e 'const line=(await Bun.stdin.text()).trim().split("\n").pop(); const r=JSON.parse(line); if(r.result?._meta?.exit_code!==0) process.exit(1);'
+expect_rc 3 E_BANNED_FLAG "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --force --json
+for N in 1 2 3 4; do expect_rc 2 E_CONTRACT_VIOLATION "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json; done
+expect_rc 2 E_THRASH_COOLDOWN "$BIN" emit escrow_order:ord_900.steward_approved '{"gate_id":"x","decision":"approve"}' --json
+unset CAPCLI_PERMIT
+"$BIN" data blob get "$BLOB_SHA" --out "$WORK/restored.pdf" >/dev/null
+cmp -s "$WORK/invoice_900.pdf" "$WORK/restored.pdf"
+"$BIN" data backup "$WORK/backups" >/dev/null
+"$BIN" down >/dev/null
+DAEMON_PID=""
+SNAP_ID=$(bun -e 'const fs=require("node:fs"); const files=fs.readdirSync(process.argv[1]).filter(f=>f.endsWith(".db")).sort(); console.log(files[0].replace(/\.db$/,""));' "$STATE_DIR/private/snapshots")
+"$BIN" data restore "$SNAP_ID" >/dev/null
+"$BIN" up --env sim --webhook-addr 127.0.0.1:0 --rpc-addr 127.0.0.1:0 >/tmp/capcli-e2e-up2.log 2>&1 &
+DAEMON_PID=$!
+wait_up
+"$BIN" permit revoke "$AGT_PERMIT" --dry-run >/dev/null
+"$BIN" permit revoke "$AGT_PERMIT" --confirm >/dev/null
+"$BIN" down >/dev/null
+DAEMON_PID=""
```

