Objective
- capcli escrow-system example verifies and runs end to end against the compiled binary: typecheck, unit tests, package build, binary compile, and examples/escrow-system/e2e.sh all pass.
Requirements
- SQL prover supports CAST(... AS INTEGER/INT/REAL/NUMERIC/TEXT), CASE WHEN ... THEN ... ELSE ... END, 2-column @priority ORDER BY <prio> (ASC|DESC), <key> ASC, cursor_priority in RESERVED_PARAMS, priorityCol propagation into priority_col.
- View directive comments (-- @cell, -- @key, -- @priority, -- @optional, -- @fence-cols) are parsed and applied to the registry view entry; a single trailing semicolon is accepted; other SQL comments remain forbidden.
- Topic delivery to partitioned cells loads state and resolves ctx.partitionKey from payload; partitioned cell messages without an explicit partition in the target resolve the partition key from payload for state lookup, busy-key claiming, and ctx.partitionKey.
- Manual-review race boundary: no precondition on Io, no capture_authorized hop, MAX_CELL_MESSAGES = 10; stripe_intent_ready reads fresh risk + policy same turn; checkout_submitted keeps view_fence on ledger.reserve.
- Handler complexity limits, message count 10/10, rights 9/12, zero comments in code, every SQL view passes view_proof.
- Worker bundles stay within MAX_WORKER_BUNDLE_BYTES = 32768.
Design
- SDK cell(...).messages({...}) uses a plain top-bound constraint (MessagePayloadBound) with bivariant prefetch/upcast function types, so TMsgs preserves message specs and handler/view/fixture/subscribe callbacks infer payload, state, and ctx. Prefetch callback payloads carry explicit annotations.
- Generated and starter contracts declarations are self-contained exported interfaces (CellMessages, TopicMessages, IoOperations, Views); contracts.types.d.ts is materialized beside the worktree contracts.d.ts.
- Slice verify loads all cell descriptors for registry, contracts, and view state schemas; worker bundling and cell modules stay slice-scoped.
- Verify snapshot activation commits the staged bundle cutover into the snapshot store before scenario execution; scenario dispatch uses the bundle directory; scenario admission and turn commit/fault plans use the scenario clock.
- Retired cells are exempt from the at-least-one-fixture ceiling; registry transitions decode from array pairs and the legacy entries object form.
- Determinism derives the partition key from upcasted payload, then upcasted state, then fixture name for partitioned cells; prefetched view fence hashes are computed over the canonical view result envelope.
- Send effect decoding omits absent optional fields; awaitTimeout cancels the prior queued timeout in the same slot before scheduling.
- Initial-state transitions accept "null" alongside "init", "none", and "".
- Io replies inherit the source signal taint; webhook JSONPath extraction accepts the "$." prefix.
- Worker bundles resolve @capcli/sdk through the "worker" export condition to a slim runtime entry (handlers, subscribes, upcasts, ctx effects); manifest/schema/fixture construction stays in the full SDK used by verify and descriptors. DIAGNOSTIC_META derives from DIAGNOSTIC_CODES order with exit-code overrides.
- RPC client relativizes bundle_out/out/arg paths and the out header when they fall inside the workspace; blob uploads infer mime from file extension; emit responses carry state_modified; sync frame JSON carries items alongside entities; --if-state reads the if_state arg and rejects targets absent from the fenced view with E_HIDDEN_TARGET; MCP stdio results carry _meta.outcome.
Verification
- bun run typecheck: exit 0.
- bun run build: exit 0.
- bun run compile: exit 0.
- sh examples/escrow-system/e2e.sh < /dev/null: exit 0.
- bun test --concurrent --pass-with-no-tests: 94 pass, 0 fail; exit 1 from the 0.90 coverage threshold at 39.18% line coverage. The threshold failure predates this work (HEAD: 93 pass, 1 fail, 31.60%).
- bun run lint:gate: exit 1 with 170 violations; HEAD carries 250. Remaining violations are pre-existing file-size, complexity, layer-boundary, and circular-import findings.
- bun run lint:biome: exit 1 on pre-existing repomix.config.json parse diagnostics and one sql-parse lint; changed files are biome-clean.
Work State
Completed
- Escrow e2e passes every stage: seed init/verify, escrow init, surface refresh, worktree slice, secrets/permits, daemon lifecycle, status/query, verify contracts-only/fast-slice/slice/bundle-out with scenario, apply approval flow, live emit with blob upload, scaffold, dedup, inspect surfaces, dlq replay, approval gate, stale fence, sync query/poll, hidden-target fence, scope denial, MCP query, banned flag, thrash cooldown, blob get, backup, restore, permit revoke, daemon down.
- Escrow worker bundle measures 31468 bytes in the bundling probe, within the 32768 limit.
Blocked
- (none)
Next Move
- (none; workorder complete)
Relevant Files
- packages/sdk/src/builder.phase.types.ts, packages/sdk/src/builder.types.ts, packages/sdk/src/index.ts: messages inference.
- packages/sdk/src/worker.wire.ts, packages/sdk/package.json, packages/governance/src/bundler.adapter.ts: slim worker bundle entry and worker condition.
- packages/governance/src/contracts-dts.core.ts, packages/protocol/src/contracts-starter.core.ts, packages/surface/src/fs.adapter.ts: contracts declarations.
- packages/governance/src/bundle.wire.ts, packages/governance/src/verify.wire.ts, packages/governance/src/verify-run.wire.ts, packages/governance/src/graph-checks.core.ts: slice verify and snapshot cutover.
- packages/governance/src/sql-lex.core.ts, packages/governance/src/sql-proof.core.ts: view directives and trailing semicolon.
- packages/governance/src/determinism.wire.ts, packages/governance/src/scenario-run.wire.ts, packages/protocol/src/grammar.core.ts, packages/surface/src/actions.wire.ts: determinism keys, scenario clock, fence hashes, emit state_modified.
- packages/engine/src/registry-decode.core.ts, packages/engine/src/worker.core.ts, packages/engine/src/dispatch-turn.core.ts, packages/engine/src/sqlite-signals-claim.wire.ts, packages/engine/src/dispatch-exec.wire.ts, packages/engine/src/dispatch.wire.ts, packages/engine/src/admission.wire.ts, packages/engine/src/sqlite-signals-write.wire.ts, packages/engine/src/permit.core.ts: transitions decode, effect decoding, partition resolution, turn timing, simulated admission time, Io reply taint, approval gate matching.
- packages/sdk/src/cell-runtime.core.ts, packages/sdk/src/fail.core.ts, packages/sdk/src/schema.core.ts: awaitTimeout cancel-first semantics and shared fail helpers.
- packages/protocol/src/dot-path.core.ts, packages/protocol/src/engine.types.ts, packages/protocol/src/errors.core.ts: JSONPath prefix, admission nowMs, diagnostic meta derivation.
- packages/cli/src/rpc-client.wire.ts, packages/cli/src/rpc-client.adapter.ts, packages/cli/src/stdio.adapter.ts: workspace path relativization, blob mime inference, MCP stdio _meta.
- packages/surface/src/dyffr-dispatch.wire.ts, packages/surface/src/dyffr-sync.wire.ts, packages/surface/src/sync-cache.wire.ts: if-state fence wiring, items alias, hidden-target check.
- examples/escrow-system/e2e.sh: live verification script, exit 0.
