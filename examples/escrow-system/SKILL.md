# capcli — SKILL.md (auto-generated; do not edit)

## What capcli Is (and Why)
`capcli` is a deterministic, capability-gated workflow runtime over SQLite (WAL).
It separates **pure decision code** from **state, auth, secrets, and network IO** so AI agents cannot corrupt DBs, leak secrets, double-charge APIs, or push unverified code to live traffic.

Primitives:
- `cell` — durable state-machine actor keyed by `(cell_type, scope_key, partition_key)`. Pure TS: `(state, msg, views) -> effects[]`. No `fetch`, `Date.now`, `Math.random`, FS, or env; executed cold in a sandbox.
- `signal` (`emit`) — async durable command queued to a cell (never a direct call). Crash-safe via leases, retries, and dedup. `--wait` blocks until settled or parked.
- `view` (`query`) — statically proven, tenant-isolated, read-only SQL. Emits sync token `@<tok>` for cheap diff polling (`--since`) and optimistic write fencing (`--if-state`).
- `resource` (`io`) — engine-managed HTTP outbox. Cells emit `Io` effects; engine owns vault secrets, SSRF pinning, idempotency, retries, webhooks, and leak redaction.
- `permit` / `taint` — `CAPCLI_PERMIT` bounds `scope_key`, `rights`, and `turn_budget`. Webhook/external input is `untrusted`; `require_clean=true` rejects it.
- `bundle` (`verify -> apply`) — `verify` proves AST purity, types, determinism, view isolation, and scenarios on a snapshot; `apply` atomically swaps a signed bundle (or queues approval).

## Workflows
- Operate: `capcli status --caps` -> `capcli query <view> '<json>' --fields <cols> --budget 60` -> `capcli emit <target> '<json>' --dedup-key <k> --if-state <tok> --intent "<why>" --wait` -> `capcli inspect <id>`.
- Evolve: `capcli init worktree --slice <cell>` -> edit `cells/` `views/` `resources/` `scenarios/` `lib/` -> `capcli verify --fast --slice <cell>` -> `capcli verify` -> `capcli apply --env <env> --intent "<why>"`.
- Recovery: `permit approve <gate_id> --scope-key <scope> --note "<why>" --wait` | `apply --approve <pending_id>` | `emit --replay-dlq <sig_id> --dry-run|--confirm` | `data repair <cell>:<pk> [--drop-poison]` | `data reconcile-io <io_id> --resolution ok|fail` | `init scaffold --from-corr <corr_id> --to-fixture|--to-mock`.

## Hard Rules
- Never emit `topic.*`, `io_reply`, or internal self-reply targets externally.
- Never omit `--intent` (non-dev) or `--dedup-key` (retryable writes).
- Never loop on `E_PERMISSION_DENIED` (repeated denials trigger `E_THRASH_COOLDOWN`).
- Never re-emit on `E_IO_AMBIGUOUS`; run `data reconcile-io` first.
- Never edit `SKILL.md` or `contracts.d.ts` by hand (`verify` enforces hash equality).

## System Manifest
- `dedup_ttl_ms=604800000` `lease_ttl_ms=30000` `max_attempts=3` `max_call_egress_bytes=5242880` `max_indexes=8` `max_journal_hot_days=30` `max_pending_applies=3` `max_prefetch_bytes=1048576` `max_webhook_payload_bytes=1048576` `timeout_ms=10000`
- `blobs`: `allowed_mime=application/json,application/pdf` `max_upload_bytes=10485760` `strict_blob_isolation=true`

## Cells
| id | schema_ver | mode | retired | state_status | state_fields | outbound_edges |
|---|---|---|---|---|---|---|
| `buyer_profile` | `1` | `partitioned(account_id)` | `—` | `—` | `account_id:string,blocked:boolean,manual_review:boolean,tier:standard\|vip` | `—` |
| `escrow_order` | `2` | `partitioned(order_id)` | `—` | `awaiting_approval\|awaiting_payment\|captured\|disputed\|failed\|reserved\|webhook_received` | `approval_gate:{gate_id,reason}\|null,buyer:{account_id,email,tax_ref},escrow:{currency,gross_cents,psp_intent_id,receipt_blob,splits}\|null,meta:{last_corr_id,turn_seq},status` | `escrow_order.ledger_reserved,escrow_order.saga_timeout,escrow_order.stripe_captured,escrow_order.stripe_intent_ready,escrow_order.stripe_terminal_reply,ledger.commit,ledger.refund,ledger.release,ledger.reserve,topic.escrow_event` |
| `ledger` | `1` | `partitioned(order_id)` | `—` | `committed\|open\|refunded\|released\|reserved` | `amount_cents:int,hold_id:string\|null,status` | `—` |
| `legacy_fee_calc` | `1` | `stateless` | `—` | `null` | `null` | `—` |
| `notify` | `1` | `stateless` | `—` | `null` | `null` | `—` |
| `risk_policy` | `1` | `singleton` | `—` | `—` | `freeze_captures:boolean,high_value_cents:int` | `—` |

## Messages
| target | kind | require_clean | require_right | payload | prefetch |
|---|---|---|---|---|---|
| `buyer_profile.upsert` | `external` | `—` | `—` | `account_id:string,blocked:boolean,manual_review:boolean,tier:standard\|vip` | `—` |
| `escrow_order.checkout_submitted` | `external` | `—` | `—` | `buyer_account_id:string,buyer_email:string,buyer_tax_ref:string,gross_cents:int,invoice_pdf_blob:string\|null,merchants:{bps:int,merchant_id:string}[],order_id:string` | `buyer_risk_profile` |
| `escrow_order.fraud_flagged` | `external` | `—` | `—` | `order_id:string,reason:string` | `—` |
| `escrow_order.ledger_reserved` | `self` | `—` | `—` | `hold_id:string,ok:boolean` | `—` |
| `escrow_order.reconcile_webhook` | `external` | `—` | `—` | `decision:commit\|release,psp_intent_id:string` | `—` |
| `escrow_order.saga_timeout` | `self` | `—` | `—` | `phase:approval\|capture\|intent\|reserve` | `—` |
| `escrow_order.steward_approved` | `gate` | `—` | `—` | `decision:approve\|reject,gate_id:string,note?:string` | `—` |
| `escrow_order.stripe_captured` | `io_reply(stripe.capture)` | `—` | `—` | `IoReply<{id:string,status:string}>` | `—` |
| `escrow_order.stripe_intent_ready` | `io_reply(stripe.create_intent)` | `—` | `—` | `IoReply<{client_secret:string,id:string}>` | `—` |
| `escrow_order.stripe_terminal_reply` | `io_reply(stripe.cancel_intent\|refund)` | `—` | `—` | `IoReply<{id:string,status:string}>` | `—` |
| `escrow_order.stripe_webhook_captured` | `webhook(stripe)` | `false` | `—` | `captured_cents:int,order_id:string,psp_intent_id:string,webhook_ts:int` | `—` |
| `ledger.commit` | `external` | `—` | `—` | `order_id:string,settled_cents:int` | `—` |
| `ledger.refund` | `external` | `—` | `—` | `order_id:string` | `—` |
| `ledger.release` | `external` | `—` | `—` | `order_id:string` | `—` |
| `ledger.reserve` | `external` | `—` | `—` | `amount_cents:int,order_id:string` | `—` |
| `legacy_fee_calc.noop` | `external` | `—` | `—` | `{}` | `—` |
| `notify.slack_ack` | `io_reply(slack.post_message)` | `—` | `—` | `IoReply<{ok:boolean,ts?:string}>` | `—` |
| `risk_policy.configure` | `external` | `—` | `approve:escrow.policy` | `freeze_captures:boolean,high_value_cents:int` | `—` |
| `risk_policy.reset` | `external` | `—` | `—` | `{}` | `—` |

## Topics (internal-only)
| topic | payload |
|---|---|
| `topic.escrow_event` | `account_id:string,gate_id?:string,kind:string` |
| `topic.fraud_flagged` | `order_id:string,reason:string` |

## Views
| id | key_col | key_cell | priority_col | optional_params | fence_cols | root_only | columns |
|---|---|---|---|---|---|---|---|
| `buyer_risk_profile` | `account_id` | `buyer_profile` | `—` | `account_id` | `blocked,manual_review` | `false` | `account_id:string,blocked:int,manual_review:int,row_epoch:int,tier:standard\|vip` |
| `escrow_queue` | `order_id` | `escrow_order` | `risk_rank` | `status_filter` | `—` | `false` | `buyer_account_id:string,gross_cents:int\|null,order_id:string,risk_rank:int,row_epoch:int,status:awaiting_approval\|awaiting_payment\|captured\|disputed\|failed\|reserved\|webhook_received` |
| `risk_policy_current` | `policy_key` | `risk_policy` | `—` | `—` | `—` | `false` | `freeze_captures:int,high_value_cents:int,policy_key:string,row_epoch:int` |

Builtin views: `ambiguous`, `cell_state`, `dlq`, `inbox`, `pending_applies`, `quarantined`, `subsequences`, `turns`.

## Resources
| id | base_url_ref | ops | vault_refs | webhook |
|---|---|---|---|---|
| `slack` | `endpoint://slack_api` | `post_message(req:{channel:string,text:string},res:{ok:boolean,ts?:string})` | `vault://slack_bot_token` | `—` |
| `stripe` | `endpoint://stripe_api` | `cancel_intent(req:{id:string},res:{id:string,status:string}),capture(req:{amount_to_capture:int,id:string},res:{id:string,status:string}),create_intent(req:{amount:int,currency:USD},res:{client_secret:string,id:string}),refund(req:{payment_intent:string},res:{id:string,status:string})` | `vault://stripe_sk,vault://stripe_whsec,vault://stripe_whsec_next` | `POST /webhooks/stripe header=stripe-signature scheme=stripe_v1 content_type=application/json tolerance_seconds=300 target=escrow_order.stripe_webhook_captured` |

## Exit Codes
`0=OK` | `1=ERROR_POLICY_OR_CONTRACT` | `4=CONFLICT_REFETCH` | `5=FAULT_ENGINE_OR_IO` | `6=NEEDS_INPUT_OR_APPROVAL_OR_PARKED`

## Diagnostics
| code | domain | exit |
|---|---|---|
| `E_APPROVAL_REQUIRED` | `apply` | `6` |
| `E_BANNED_FLAG` | `surface` | `1` |
| `E_BUDGET_EXHAUSTED` | `policy` | `—` |
| `E_CAS_DRIFT` | `surface` | `—` |
| `E_CONTRACT_VIOLATION` | `policy` | `1` |
| `E_DISK_MARGIN` | `store` | `—` |
| `E_EGRESS_OVERFLOW` | `worker` | `—` |
| `E_ENV_MISMATCH` | `store` | `1` |
| `E_FIELD_MASKED` | `policy` | `—` |
| `E_HIDDEN_TARGET` | `policy` | `4` |
| `E_IDENTITY_MISMATCH` | `store` | `—` |
| `E_IO_AMBIGUOUS` | `io` | `—` |
| `E_IO_RATE_LIMIT` | `io` | `—` |
| `E_IO_SSRF` | `io` | `—` |
| `E_IO_UPSTREAM` | `io` | `—` |
| `E_LEASE_RECLAIMED` | `worker` | `—` |
| `E_MIRROR_FENCED` | `store` | `—` |
| `E_MIRROR_IO` | `store` | `—` |
| `E_MISSING_SECRET` | `io` | `—` |
| `E_NEEDS_INPUT` | `surface` | `6` |
| `E_PERMISSION_DENIED` | `policy` | `1` |
| `E_PERMIT_INVALID` | `policy` | `—` |
| `E_PERMIT_REVOKED` | `policy` | `—` |
| `E_PREFETCH_OVERFLOW` | `store` | `—` |
| `E_QUEUE_FULL` | `store` | `—` |
| `E_SANDBOX_UNAVAILABLE` | `worker` | `—` |
| `E_SCHEMA_DRIFT` | `store` | `—` |
| `E_SCOPE_DENIED` | `policy` | `1` |
| `E_SECRET_LEAK` | `worker` | `—` |
| `E_STALE_FENCE` | `policy` | `4` |
| `E_TAINT_REJECTED` | `policy` | `—` |
| `E_THRASH_COOLDOWN` | `policy` | `1` |
| `E_TXN_TIMEOUT` | `store` | `—` |
| `E_VERIFY_AST` | `verify` | `—` |
| `E_VERIFY_COMPILE` | `verify` | `—` |
| `E_VERIFY_DETERMINISM` | `verify` | `—` |
| `E_VERIFY_RESOURCE` | `verify` | `—` |
| `E_VERIFY_SCENARIO` | `verify` | `—` |
| `E_VERIFY_SCOPE` | `verify` | `—` |
| `E_VERIFY_VIEW` | `verify` | `—` |
| `E_WAIT_PARKED` | `surface` | `6` |
| `E_WORKER_CRASH` | `worker` | `—` |
| `E_WORKER_TIMEOUT` | `worker` | `—` |