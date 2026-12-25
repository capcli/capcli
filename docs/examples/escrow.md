# Escrow example rules

Domain rules for the escrow reference system (`examples/escrow-system/`, walkthrough in `docs/capcli.demo.md`).
These are example-application law, not platform invariants; the platform spec is `docs/capcli.architecture.md`.

## Fraud flagging (direct message, not topic)

Externally invocable domain actions are direct `Cell` messages (escrow: `escrow_order:<order_id>.fraud_flagged { order_id, reason }`, `require_clean: true`, `require_right: 'approve:escrow.fraud'`, settling a captured/awaiting order to `disputed` with Stripe refund/cancel + `ledger.refund`/`ledger.release`; fraud on a nonexistent order dead-letters `unknown_order`, on a `disputed` order `already_disputed`, on a `failed` order `invalid_fraud_state`; the `topic.fraud_flagged` subscription remains for internal fan-out).


## Checkout retry / idempotent resume

Escrow `checkout_submitted` retry with the same buyer/gross is an idempotent resume (re-drives reserve/intent/capture from the stranded stage, re-sends `ledger.commit` when captured, no-ops at the approval gate); a different buyer/gross or a `failed`/`disputed` order dead-letters `duplicate_checkout_init`.


## requireRight bindings + checkout law

Escrow bindings: `escrow_order.steward_approved` → `approve:escrow.high_value`, `escrow_order.fraud_flagged` → `approve:escrow.fraud`, `risk_policy.configure` / `risk_policy.reset` → `approve:escrow.policy` (an `emit:risk_policy.*`-only agent is denied; a clean steward `Permit` holding `approve:escrow.policy` configures/resets the singleton, reflected in `view:risk_policy_current`, reset tombstoning to the empty/default view). Escrow checkout law: `merchant_id` is a non-empty `[A-Za-z0-9_-]{1,128}` id, merchant entries are unique, every `bps > 0`, and `bps` sums to `10000`; `buyer_account_id` follows the same id grammar and `buyer_email` is a single-`@` address with non-empty sides and no whitespace/control/bidi characters (violations dead-letter `invalid_checkout_amounts`/`invalid_checkout_input`). Rounding law: `net_pool = floor(gross_cents * 9500 / 10000)` at the 500 bps platform fee, each non-last merchant share is `floor(net_pool * bps / 10000)`, the last merchant receives `net_pool - allocated`, and `fee = gross_cents - net_pool`, so `sum(share_cents) + fee == gross_cents` exactly (101c splits 95 + fee 6; 1c splits 0 + fee 1).


## Stripe webhook field mapping

escrow maps `$.created` → `webhook_ts`, `$.data.object.id` → `psp_intent_id`, `$.data.object.amount_received` → `captured_cents`, `$.data.object.metadata.{scope_key,order_id}` → scope/partition.


## Checkout terms dedup

Resuming an escrow checkout with changed merchants, buyer, tax, gross, or invoice terms fails `checkout_terms_changed`.

