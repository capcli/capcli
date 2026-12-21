Objective
- Apply the user's patch set (SQL prover support for CAST/CASE/@priority, engine partitioned-topic delivery fix, compiled-binary/governance adapter fixes, escrow-system hardening) to capcli, then verify live with tsc, bun test, bun build, and examples/escrow-system/e2e.sh against the rebuilt binary.
Requirements
- Preserve SQL prover additions: CAST(... AS INTEGER/INT/REAL/NUMERIC/TEXT), CASE WHEN ... THEN ... ELSE ... END, 2-column @priority ORDER BY <prio> (ASC|DESC), <key> ASC, cursor_priority in RESERVED_PARAMS, priorityCol propagation into priority_col.
- Preserve engine fix: topic.* delivery to partitioned cells loads state and resolves ctx.partitionKey from payload (targetCellPart / resolveTurnPartitionKey).
- Preserve binary/adapter fixes: bundler.adapter.ts scenario bootstrap imports @capcli/governance; staging.adapter.ts symlinks governance; fs.adapter.ts resolves embedded packages under $bunfs; e2e.sh sets CAPCLI_STATE_DIR/CAPCLI_PERMIT and grants view:risk_policy_current.
- Preserve escrow hardening: isValidMerchantSplits, isValidWebhookReplayWindow signature change, stripe cancel_intent, new views/risk_policy_current.sql, partition checks in buyer_profile/ledger, ledger refund/refunded, stripe_intent_cancelled message/rights/policy prefetch/risk .find/fraud handler/fixtures/scenario assertion.
- User-stated design boundary for #6 (manual_review race): do NOT add precondition to Io or a capture_authorized hop (would exceed MAX_CELL_MESSAGES = 10); stripe_intent_ready reads fresh risk + policy same turn; checkout_submitted keeps view_fence on ledger.reserve.
- Constraints claimed by user: all functions under MAX_HANDLER_COMPLEXITY = 10, message count 10/10, rights 9/12, zero comments, every SQL view passes view_proof.
- Do not overwrite pre-existing unrelated repomix.config.json modification.
Decisions
- Applied all patch targets once using later/fuller duplicate versions; added fail(reason: string): Effect to TerminalEffectCtx in escrow_order/src/logic.ts.
- Converted escrow fixture constants to factory functions (highValueApprovalFixture(), v1CheckoutFixture(), fraudRefundFixture()) to satisfy AST purity rule mutable top-level container forbidden in module.
- Added missing idempotencyHeader: "Idempotency-Key" to idempotent POST ops in examples/escrow-system/resources/slack.ts and stripe.ts to satisfy resource validation.
- Added "sideEffects": false to packages/protocol/package.json and packages/sdk/package.json to tree-shake worker bundles under 32768 bytes.
- Compiled-binary fixes applied: bundler.adapter.ts pick/pickResource/named-export fallback, BUN_BE_BUN=1, stderr hints, Bun.write(Bun.stdout, ...); fs.adapter.ts $bunfs fallbacks; ts-lib-cache.adapter.ts typescript lib fallback.
- Changed CaptureCommitCtx/FraudEffectCtx from interface extends TerminalEffectCtx to intersection type aliases to resolve overload conflicts on send.
- Added explicit callback parameter annotations to escrow prefetch (p: { buyer_account_id: string }, _p: unknown, state: EscrowOrderState | null) as a temporary workaround while investigating SDK inference.
- bun run build and bun run compile succeeded; bun run typecheck and bun test --concurrent --pass-with-no-tests pass.
- bun run lint:biome still fails largely on pre-existing repomix.config.json/existing diagnostics; not yet addressed.
Work State
Completed
- All SQL prover, engine, adapter, and escrow patch targets applied; typecheck/tests/build/compile pass.
- Compiled binary seed workspace init --seed + verify passes.
- Escrow e2e progressed past init/secrets/permits/daemon startup/status/query checks.
- AST purity failure fixed by fixture factory functions.
- Resource validation failure (idempotent POST post_message requires idempotencyHeader) fixed for slack/stripe.
- Fixed staged loader failure (mod.manifest.id undefined) for named-export cells via bootstrap/wrapper export detection.
- Logic.ts CaptureCommitCtx/FraudEffectCtx overload errors resolved by intersection aliases (no longer reported by staged tsc).
Active
- examples/escrow-system/e2e.sh fails at "$BIN" verify --contracts-only with E_VERIFY_COMPILE hint 'p' is possibly 'null'.
- Current staged repro /tmp/tmp.2UUVYIlPk0 bunx tsc --noEmit -p tsconfig.json errors are all in cells/escrow_order/index.ts: handler destructuring state/payload/views/ctx implicit any across lines 121–232, r implicit any at 125/164, CellContext not assignable to FraudEffectCtx at 255 (self returns `escrow_order.${any}` vs "escrow_order.stripe_intent_cancelled"), and fixture .turn(...) rejecting non-subscribe message names (e.g. "stripe_intent_ready" / "checkout_submitted" not assignable to "topic.fraud_flagged").
- Root symptoms point to .messages({...}) generic inference collapsing to TMsgs = {} (messages signature resolves as (messages: {}) => ...), which cascades into implicit-any handlers, fixture message union restricted to TSubs, and self typing failure.
- The checkout_submitted message includes upcast: (u) => u.from(1, checkoutSubmittedV1Schema, upcastV1Checkout); earlier probes showed removing/loosening upcast restored messages inference, but recent probes (including without upcast) now also show messages sig: (messages: {}) in /tmp/tmp.2UUVYIlPk0, so cause is not fully isolated.
- Tested CellMessageSpec.upcast variants (MessageUpcastBuilder<JcsValue>, any, unknown, base never) and .messages constraint variants (no NoInfer, CellMessageShape/CellMessageSpecBase/schema constraint intersections): none produced working inference in current staged workspace.
- Discovered materializeEmbeddedSdkAdapter writes .capcli/worktree/contracts.d.ts as @capcli/contracts/dist/index.d.ts (export type {...} from "./contracts.types.js"), but contracts.types.d.ts is not copied beside it; staged .capcli/worktree/contracts.d.ts is 129 bytes and references missing ./contracts.types.js.
- Replacing staged contracts.d.ts with STARTER_CONTRACTS_DTS (216 bytes, matching .capcli/public/contracts.d.ts) or adding contracts.types.d.ts did not fix current probe failures.
- Staged .capcli/worktree/sdk/builder.types.d.ts and builder.phase.types.d.ts currently match repo packages/sdk/dist exactly (diff 0).
Blocked
- (none)
Next Move
1. Resolve SDK type inference for cell(...).messages({...}) so TMsgs preserves all message specs and callbacks infer payload/state/ctx; verify with escrow_order/index.ts and a minimal probe in /tmp/tmp.2UUVYIlPk0.
2. Fix embedded declarations: ensure materializeEmbeddedSdkAdapter/staging copies contracts.types.d.ts beside .capcli/worktree/contracts.d.ts (or writes self-contained starter declarations) so @capcli/contracts resolves in staged worktree and in-memory verify.
3. Re-check TerminalEffectCtx/FraudEffectCtx self typing once TMsgs inference works; adjust only if error remains.
4. Rebuild (bun run build, bun run compile) and rerun sh examples/escrow-system/e2e.sh until exit 0; fix subsequent failures.
5. Re-run bun run typecheck, bun test --concurrent --pass-with-no-tests, bun run build, bun run compile; check lint/gate for newly introduced issues.
Relevant Files
- packages/surface/src/fs.adapter.ts: materializeEmbeddedSdkAdapter writes package contracts.d.ts referencing missing ./contracts.types.js; $bunfs fallbacks; check materializeWorktreeSdkSurface.
- packages/governance/src/staging.adapter.ts: collectTypecheckSupportFiles copies contracts/dist under node_modules but does not materialize contracts.types.d.ts beside worktree contracts.d.ts.
- packages/governance/src/ts-typecheck.core.ts: strict staged typecheck options and PKG_ENTRY_MAP resolution.
- packages/sdk/src/builder.types.ts: .messages self-referential generic constraint and .subscribes typing.
- packages/sdk/src/builder.phase.types.ts: CellMessageSpec, MessageUpcastBuilder, MessageUpcastStep, PrefetchSlotAny, InferMessagePayload, FixtureFactory.
- examples/escrow-system/cells/escrow_order/index.ts: prefetch annotations, handlers, fixtures, subscribe wiring, upcast on checkout_submitted.
- examples/escrow-system/cells/escrow_order/src/logic.ts: TerminalEffectCtx, CaptureCommitCtx/FraudEffectCtx intersections, failAndReleaseEffects, fraudFlaggedEffects.
- examples/escrow-system/cells/escrow_order/fixtures/turns.ts: fixture factory functions.
- examples/escrow-system/e2e.sh: live verification script; fails at verify --contracts-only.
- packages/governance/src/bundler.adapter.ts: compiled-binary bootstrap/export detection and worker bundling.
- packages/contracts/dist/contracts.types.d.ts: existing declaration file not copied into worktree by materializeEmbeddedSdkAdapter.
Important Context
- Repo /home/realme-book/Project/code/capcli; all changes are uncommitted; repomix.config.json was pre-existing modified and untouched.
- Latest e2e failure log /tmp/opencode/e2e.log; staged repro /tmp/tmp.2UUVYIlPk0; earlier HEAD-file comparison temp /tmp/tmp.DHl2EpDvr0.
- verify --contracts-only typecheck uses strict, noImplicitAny, noUncheckedIndexedAccess, exactOptionalPropertyTypes, skipLibCheck: true; missing declarations inside .d.ts can silently collapse imported types.
- Escrow e2e uses compiled binary dist/capcli; init worktree --slice escrow_order calls materializeEmbeddedSdk, overwriting .capcli/worktree/contracts.d.ts.
- Probe helper scripts /tmp/opencode/inspect_probe.cjs and /tmp/opencode/test_msgs.py exist for staged type inference experiments; staged workspace currently restored to original SDK .d.ts files and original 129-byte contracts.d.ts.
- STARTER_CONTRACTS_DTS is defined in packages/protocol/src/contracts-starter.core.ts and matches .capcli/public/contracts.d.ts (216 bytes).
- examples/escrow-system/resources/stripe.ts has idempotencyHeader on create_intent, capture, and other idempotent POST ops; slack.ts has it on post_message.
- Starter worker bundle ~30835 bytes, verify escrow cell bundle also passes 32768 limit.