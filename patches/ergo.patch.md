```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -71,20 +71,20 @@
 - **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
-- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(...)|stateless()|singleton().limits(...).schemaVer(n).state(s.object(...)).indexes([...]).rights([...]).messages({...}).on(...).subscribes(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) with explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
 - **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.ts`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
-- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, \`Bun.spawn\`, \`Bun.serve\`, \`Bun.connect\`), \`node:*\`, \`fetch\`, \`WebSocket\`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping \`cells/<id>/\` (except verified \`lib/\`).
+- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
   - Single-file: `cells/<id>.ts` exporting `{ manifest, handle, fixtures }` via `cell(...).build()` (or direct exports).
   - Flat directory: `cells/<id>/` (`index.ts` calling `cell(...).build()`, split pure files in `src/`, and `fixtures/`). Nested sub-cells and separate hand-maintained `cell.manifest` JSON files forbidden.
   - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
 - **One Storage Model (`JSON` + Expression Indexes):**
-  - Stateful `CellInstance`s (`partitioned(partition_by)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `dedup_keys` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
+  - Stateful `CellInstance`s (`partitioned(partition_by, opts?)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `dedup_keys` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
   - Multi-row invariants lift `partition_key` to the invariant boundary (e.g., `ledger_id`) inside one JSON document.
-  - Fast relational lookups declare inline `.index()` tags on `s.*` fields or bulk `.indexes([...])` JSON path tuples (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
+  - Fast relational lookups declare inline `.index()` tags on `s.*` fields or typed field-path tuples inside `.state(schema, (st) => st.index([...]))` (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
   - `@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, semantic fence projection (`π_sync` vs `π_render`), and code-derived ontology generation uniformly.
 - **Manifest & Lifecycle:**
-  - The extracted `manifest` declares `schema_ver` (default `1`; `> 1` requires complete `1..schema_ver-1` `upcastState` steps and `upcastSignal` for every message whose schema changed), `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `messages` (`schema`, `prefetch?` as `View` + param bindings from `(signal.payload, state)` with `:scope_key` injected exclusively from `ctx.scopeKey`, `require_clean?`, `require_right?`, `transitions?`), `subscribes[]` (supporting optional `transitions?`, `require_clean?`), `required_rights[]`, `turn_budget_ceiling?` (per-`corr_id` recursion cap), `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`). Declared `transitions` (`['null' | status, next_status]`) are runtime-enforced by `Engine` at turn commit.
-  - Optional pure exports `upcastState(old_ver, old_schema, fn)` and `upcastSignal(msg, old_ver, old_schema, fn)` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` during `apply`: `apply` pauses `up` dispatch, evaluates batched transforms in cold `BUN_BE_BUN=1` subprocesses outside the SQLite write lock, and commits all upgraded rows atomically inside `< 50 ms` `BEGIN IMMEDIATE` CAS (asserting unchanged `state_epoch`).
+  - The extracted `manifest` derives `schema_ver` (`1 + upcasters.length`; `> 1` requires complete `1..schema_ver-1` `upcast` steps in `.state()` and per-message `upcast` for every message whose schema changed), `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `messages` (`schema`, `prefetch?` as `View` + param bindings from `(signal.payload, state)` with `:scope_key` injected exclusively from `ctx.scopeKey` and exposing `views.<k>.fence()`, `require_clean?`, `require_right?`, `transitions?`), `subscribes` (topic map declaring `{ schema, requireClean?, transitions?, handle }`), `required_rights[]`, `turn_budget_ceiling?` (per-`corr_id` recursion cap), `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`). Declared `transitions` (`['null' | status, next_status]`) are runtime-enforced by `Engine` at turn commit.
+  - `.state(schema, st => st.upcast(...))` and `.messages({ msg: { ..., upcast } })` emit pure `upcastState` and `upcastSignal` exports (subject to AST purity bans) that upgrade persisted `cells` and queued `signals` during `apply`: `apply` pauses `up` dispatch, evaluates batched transforms in cold `BUN_BE_BUN=1` subprocesses outside the SQLite write lock, and commits all upgraded rows atomically inside `< 50 ms` `BEGIN IMMEDIATE` CAS (asserting unchanged `state_epoch`).
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
   - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler/upcast LOC (excluding `fixtures`), `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` declared outbound `required_rights`.
-  - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `awaitReply()` helpers over these primitives.
+  - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `ctx.awaitIo()` and `ctx.awaitSend()` helpers over these primitives.
@@ -122,3 +122,3 @@
 | `Mutate(next_state \| delete)` | Writes `cells.json_state`, stamps `cells.taint` (`untrusted` if `ctx.taint === 'untrusted'`, or `'clean'` on `clean` `require_clean` sanitization), and bumps `state_epoch` (or sets `deleted_at` tombstone) |
-| `Send(target, payload, deliver_at?, reply_to?, cancel_key?, dedup_key?)` | Enqueues child `Signal`(s) (1:1 command or 1:N `subscribes[]` fan-out) |
+| `Send(target, payload, deliver_at?, reply_to?, cancel_key?, dedup_key?)` | Enqueues child `Signal`(s) (1:1 command, optionally scoped via SDK `{ partitionKey }`, or 1:N `subscribes` fan-out) |
 | `Cancel(cancel_key \| self_corr_id)` | Cancels queued `Signal`s strictly within the emitting `(cell_type, scope_key, partition_key)` matching `cancel_key` or `corr_id` (`status = 'cancelled'`) |
@@ -267,3 +267,3 @@
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`method`, `path` template with `:param` substitution, `delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), optional fallback mock stubs (`simMocks`), and optional `webhook` (`signature_header`, `hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key | scope_key_from`, `partition_key_from?`, `payload_map?` pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`) lives in runtime `system.manifest` / `up` flags, and webhook `Permit`s (`taint: untrusted`) bind dynamically in `capcli.db` via `permit grant --webhook <resource_id>`—keeping mutable DB IDs and environment modes out of `bundle_sha256`.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrl, egressHosts, auth, rateLimit })` (deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`) lives in runtime `system.manifest` / `up` flags, and webhook `Permit`s (`taint: untrusted`) bind dynamically in `capcli.db` via `permit grant --webhook <resource_id>`—keeping mutable DB IDs and environment modes out of `bundle_sha256`.
 - **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver binds `:param` URL segments and query/JSON body fields from `req_payload`, joining relative `path` strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak (exit 5 on leak)`.
@@ -286,3 +286,3 @@
 packages/
-    ├── sdk/                         # 0 deps: fluent cell() chain, static s.* JSON Schema DSL, strict JCS, pure-TS sync SHA-256 HMAC, awaitReply(), stdin→stdout harness
+    ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
     ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
@@ -387,3 +387,3 @@
 2. **Explore Safely:** Run CLI `query` + `emit io.<resource>.<op> --corr <id>` in `sim` via `init resource --openapi`; halt cleanly (`exit 6`) on `E_MISSING_SECRET` without asking for secrets in chat.
-3. **Contract-First Pure Reducers:** Author `cell()` chain contracts (concurrency, state, rights, message schemas) + `views/*.sql` + `scenarios` first (`verify --contracts-only`). Keep stateless logic in `lib/` (within LOC ceilings); use SDK `awaitReply()` + scheduled `deliver_at` timeouts for multi-step `Io` sagas.
+3. **Contract-First Pure Reducers:** Author `cell()` chain contracts (concurrency, state, rights, message schemas) + `views/*.sql` + `scenarios` first (`verify --contracts-only`). Keep stateless logic in `lib/` (within LOC ceilings); use SDK `ctx.awaitIo()` / `ctx.awaitSend()` + scheduled `deliver_at` timeouts for multi-step `Io` sagas.
 4. **Crystallize:** Run `query subsequences`; convert stabilized `corr_id` traces via `data trace <corr> --to-cell` into verified TypeScript `cell()` `Cell`s + `golden: true` fixtures.
@@ -400,3 +400,3 @@
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Enforces `lstat`/`O_NOFOLLOW` non-symlink/non-hardlink snapshot confinement within `<worktree>` before reading any source; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler/upcast LOC excluding `fixtures`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Enforces `lstat`/`O_NOFOLLOW` non-symlink/non-hardlink snapshot confinement within `<worktree>` before reading any source; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler/upcast LOC excluding `fixtures`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js`.
@@ -457,3 +457,3 @@
 - Zero-dep fluent Elysia-style `cell()` + static `s.*` TS SDK (`s.ref`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS + inbound `require_right` gating.
+- Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `ctx.awaitIo()` / `ctx.awaitSend()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` (`views.<k>.fence()`) CAS + inbound `require_right` gating.
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -106,44 +106,40 @@
 // resources/stripe.ts
 import { resource, s } from '@capcli/sdk';
 
 export default resource('stripe')
-  .baseUrl('https://api.stripe.com/v1')
-  .egressHosts(['api.stripe.com'])
-  .vault(['vault://stripe_sk', 'vault://stripe_whsec'])
-  .auth({ type: 'bearer', vaultRef: 'vault://stripe_sk' })
-  .rateLimit({ callsPerMin: 300, callsPerMonth: 500_000 })
+  .http({
+    baseUrl: 'https://api.stripe.com/v1',
+    egressHosts: ['api.stripe.com'],
+    auth: { type: 'bearer', vaultRef: 'vault://stripe_sk' },
+    rateLimit: { callsPerMin: 300, callsPerMonth: 500_000 },
+  })
   .openapiLock({
     specSha256: '7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3',
     ops: ['create_intent', 'capture', 'refund'],
   })
   .operations({
     create_intent: {
       method: 'POST',
       path: '/payment_intents',
       delivery: 'at_most_once',
       req: s.object({ amount: s.int(), currency: s.literal('USD') }),
       res: s.object({ id: s.string(), client_secret: s.string().secret() }),
+      simMock: { id: 'pi_sim_100', client_secret: 'sk_test_sim_secret' },
     },
     capture: {
       method: 'POST',
       path: '/payment_intents/:id/capture',
       delivery: 'idempotent',
       req: s.object({ id: s.string(), amount_to_capture: s.int() }),
       res: s.object({ id: s.string(), status: s.string() }),
+      simMock: { id: 'pi_sim_100', status: 'succeeded' },
     },
     refund: {
       method: 'POST',
       path: '/refunds',
       delivery: 'at_most_once',
       req: s.object({ payment_intent: s.string() }),
       res: s.object({ id: s.string(), status: s.string() }),
+      simMock: { id: 're_sim_100', status: 'succeeded' },
     },
   })
   .webhook({
     signatureHeader: 'stripe-signature',
     scheme: 'stripe_v1',
     vaultRef: 'vault://stripe_whsec',
     toleranceSeconds: 300,
     target: 'escrow_order.stripe_webhook_captured',
     scopeKeyFrom: '$.data.object.metadata.scope_key',
     partitionKeyFrom: '$.data.object.metadata.order_id',
     payloadMap: {
       order_id: '$.data.object.metadata.order_id',
       psp_intent_id: '$.data.object.id',
       captured_cents: '$.data.object.amount_received',
       webhook_ts: '$.created',
     },
   })
-  .simMocks({
-    create_intent: { id: 'pi_sim_100', client_secret: 'sk_test_sim_secret' },
-    capture: { id: 'pi_sim_100', status: 'succeeded' },
-    refund: { id: 're_sim_100', status: 'succeeded' },
-  })
   .build();
 ```
 
 ### `resources/slack.ts`
 
 ```ts
 // resources/slack.ts
 import { resource, s } from '@capcli/sdk';
 
 export default resource('slack')
-  .baseUrl('https://slack.com/api')
-  .egressHosts(['slack.com'])
-  .vault(['vault://slack_bot_token'])
-  .auth({ type: 'bearer', vaultRef: 'vault://slack_bot_token' })
-  .rateLimit({ callsPerMin: 60, callsPerMonth: 50_000 })
+  .http({
+    baseUrl: 'https://slack.com/api',
+    egressHosts: ['slack.com'],
+    auth: { type: 'bearer', vaultRef: 'vault://slack_bot_token' },
+    rateLimit: { callsPerMin: 60, callsPerMonth: 50_000 },
+  })
   .operations({
     post_message: {
       method: 'POST',
       path: '/chat.postMessage',
       delivery: 'idempotent',
       req: s.object({ channel: s.string(), text: s.string() }),
       res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
+      simMock: { ok: true, ts: '1700000000.000100' },
     },
   })
-  .simMocks({
-    post_message: { ok: true, ts: '1700000000.000100' },
-  })
   .build();
 ```
@@ -211,7 +207,7 @@
 export const { manifest, handle, fixtures } = cell('buyer_profile')
   .doc('Buyer risk posture & manual-review flags keyed by account_id')
-  .partitioned('account_id', 'permanent')
+  .partitioned('account_id')
   .state(
     s.object({
       account_id: s.string(),
@@ -230,14 +226,16 @@
       requireClean: true,
     },
   })
-  .on('upsert', ({ payload, ctx }) => [
-    ctx.mutate({
-      account_id: payload.account_id,
-      blocked: payload.blocked,
-      manual_review: payload.manual_review,
-      tier: payload.tier,
-    }),
-  ])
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
   .fixtures((f) => [
     f.turn({
@@ -257,7 +255,7 @@
 export const { manifest, handle, fixtures } = cell('ledger')
   .doc('Double-entry escrow fund reservation actor keyed by order_id')
-  .partitioned('order_id', 'permanent')
+  .partitioned('order_id')
   .state(
     s.object({
       status: s.enum(['open', 'reserved', 'committed', 'released']).index(),
@@ -285,26 +283,27 @@
       transitions: [['reserved', 'released']],
     },
   })
-  .on('reserve', ({ state, payload, ctx }) => {
-    const replyTarget = ctx.replyTo ?? `escrow_order:${payload.order_id}.ledger_reserved`;
-    if (payload.amount_cents <= 0 || (state && state.status !== 'open')) {
-      return [ctx.send(replyTarget, { hold_id: '', ok: false })];
-    }
-    const holdId = ctx.uuid();
-    return [
-      ctx.mutate({ status: 'reserved', amount_cents: payload.amount_cents, hold_id: holdId }),
-      ctx.send(replyTarget, { hold_id: holdId, ok: true }),
-    ];
+  .handlers({
+    reserve: ({ state, payload, ctx }) => {
+      if (payload.amount_cents <= 0 || (state && state.status !== 'open')) {
+        return [ctx.send('escrow_order.ledger_reserved', { hold_id: '', ok: false }, { partitionKey: payload.order_id })];
+      }
+      const holdId = ctx.uuid();
+      return [
+        ctx.mutate({ status: 'reserved', amount_cents: payload.amount_cents, hold_id: holdId }),
+        ctx.send('escrow_order.ledger_reserved', { hold_id: holdId, ok: true }, { partitionKey: payload.order_id }),
+      ];
+    },
+    commit: ({ state, payload, ctx }) => {
+      if (!state || state.status !== 'reserved') return [ctx.fail('ledger_not_reserved')];
+      return [
+        ctx.mutate({ status: 'committed', amount_cents: payload.settled_cents, hold_id: state.hold_id }),
+      ];
+    },
+    release: ({ state, ctx }) => {
+      if (!state || state.status === 'committed') return [];
+      return [ctx.mutate({ status: 'released', amount_cents: 0, hold_id: state.hold_id })];
+    },
   })
-  .on('commit', ({ state, payload, ctx }) => {
-    if (!state || state.status !== 'reserved') return [ctx.fail('ledger_not_reserved')];
-    return [
-      ctx.mutate({ status: 'committed', amount_cents: payload.settled_cents, hold_id: state.hold_id }),
-    ];
-  })
-  .on('release', ({ state, ctx }) => {
-    if (!state || state.status === 'committed') return [];
-    return [ctx.mutate({ status: 'released', amount_cents: 0, hold_id: state.hold_id })];
-  })
   .fixtures((f) => [
     f.turn({
@@ -337,35 +336,34 @@
       requireClean: true,
     },
     slack_ack: {
-      schema: s.object({
-        ok: s.boolean(),
-        data: s.object({ ok: s.boolean(), ts: s.string().optional() }).optional(),
-        error_code: s.string().optional(),
-        http_status: s.int().optional(),
-      }),
+      schema: s.ioReply('slack', 'post_message'),
       requireClean: true,
     },
   })
-  .on('dispatch', ({ payload, ctx }) => {
-    const channel = payload.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
-    const text = payload.gate_id
-      ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
-      : `[${payload.kind}] acct=${payload.account_id}`;
-
-    return [
-      ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack')),
-    ];
-  })
-  .subscribes('topic.escrow_event', ({ payload, ctx }) => {
-    const p = payload as { account_id: string; kind: string; gate_id?: string };
-    const channel = p.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
-    const text = p.gate_id ? `[${p.kind}] acct=${p.account_id} gate=${p.gate_id}` : `[${p.kind}] acct=${p.account_id}`;
-    return [ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack'))];
-  })
-  .on('slack_ack', ({ payload, ctx }) => {
-    if (!payload.ok || !payload.data?.ok) return [ctx.fail(payload.error_code ?? 'slack_post_failed')];
-    return [];
+  .handlers({
+    dispatch: ({ payload, ctx }) => {
+      const channel = payload.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
+      const text = payload.gate_id
+        ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
+        : `[${payload.kind}] acct=${payload.account_id}`;
+      return [ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack'))];
+    },
+    slack_ack: ({ payload, ctx }) => {
+      if (!payload.ok || !payload.data?.ok) return [ctx.fail(payload.error_code ?? 'slack_post_failed')];
+      return [];
+    },
   })
+  .subscribes({
+    'topic.escrow_event': {
+      schema: s.object({ account_id: s.string(), kind: s.string(), gate_id: s.string().optional() }),
+      requireClean: true,
+      handle: ({ payload, ctx }) => {
+        const channel = payload.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
+        const text = payload.gate_id ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}` : `[${payload.kind}] acct=${payload.account_id}`;
+        return [ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack'))];
+      },
+    },
+  })
   .fixtures((f) => [
     f.turn({
@@ -382,13 +380,12 @@
 ```ts
 // cells/escrow_order.ts
-import { cell, s, awaitReply } from '@capcli/sdk';
+import { cell, s } from '@capcli/sdk';
 import { computePlatformSplits, isValidWebhookReplayWindow } from '../lib/escrow_math';
 
 export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell('escrow_order')
   .doc('Durable multi-step escrow order saga with human high-value gate')
-  .partitioned('order_id', 'ephemeral', 90 * 86_400_000)
+  .partitioned('order_id', { lifecycle: 'ephemeral', ttlMs: 90 * 86_400_000 })
   .limits({ turnBudget: 14, wireBytes: 262_144, onMaxAttempts: 'pause' })
-  .schemaVer(2)
   .state(
     s.object({
       status: s
@@ -426,8 +423,28 @@
       pending_timeout_key: s.string().nullable(),
       meta: s.object({
         last_corr_id: s.string().noise(),
       }),
-    })
+    }),
+    (st) =>
+      st
+        .index(['status', 'buyer.account_id'])
+        .upcast(
+          1,
+          s.object({
+            status: s.enum(['awaiting_payment', 'reserved', 'captured', 'disputed', 'failed']),
+            buyer_id: s.string(),
+            buyer_email: s.string().pii(),
+          }),
+          (old) => ({
+            status: old.status,
+            buyer: { account_id: old.buyer_id, email: old.buyer_email, tax_ref: 'LEGACY' },
+            escrow: null,
+            approval_gate: null,
+            pending_timeout_key: null,
+            meta: { last_corr_id: 'migrated_v1' },
+          })
+        )
   )
-  .indexes([['$.status', '$.buyer.account_id']])
   .rights([
     'io:stripe.create_intent',
@@ -453,27 +470,34 @@
       prefetch: {
         risk: ['buyer_risk_profile', (p) => ({ account_id: p.buyer_account_id })],
       },
       requireClean: true,
       transitions: [['null', 'awaiting_payment']],
+      upcast: (u) =>
+        u.from(1, s.object({ order_id: s.string(), buyer_id: s.string(), gross_cents: s.int() }), (old) => ({
+          order_id: old.order_id,
+          buyer_account_id: old.buyer_id,
+          buyer_email: 'legacy@invalid',
+          buyer_tax_ref: 'LEGACY',
+          gross_cents: old.gross_cents,
+          merchants: [{ merchant_id: 'default', bps: 10_000 }],
+          invoice_pdf_blob: null,
+        })),
     },
     ledger_reserved: {
       schema: s.object({ hold_id: s.string(), ok: s.boolean() }),
-      prefetch: {
-        risk: ['buyer_risk_profile', (_p, state) => ({ account_id: state?.buyer.account_id ?? '*' })],
-      },
       requireClean: true,
       transitions: [
         ['awaiting_payment', 'reserved'],
         ['awaiting_payment', 'failed'],
       ],
     },
     stripe_intent_ready: {
-      schema: s.object({
-        ok: s.boolean(),
-        data: s.object({ id: s.string(), client_secret: s.string().secret() }).optional(),
-        error_code: s.string().optional(),
-        http_status: s.int().optional(),
-      }),
+      schema: s.ioReply('stripe', 'create_intent'),
+      prefetch: {
+        risk: ['buyer_risk_profile', (_p, state) => ({ account_id: state?.buyer.account_id ?? '*' })],
+      },
       requireClean: true,
       transitions: [
         ['reserved', 'awaiting_approval'],
@@ -493,12 +517,7 @@
       ],
     },
     stripe_captured: {
-      schema: s.object({
-        ok: s.boolean(),
-        data: s.object({ id: s.string(), status: s.string() }).optional(),
-        error_code: s.string().optional(),
-        http_status: s.int().optional(),
-      }),
+      schema: s.ioReply('stripe', 'capture'),
       requireClean: true,
       transitions: [
         ['reserved', 'captured'],
@@ -526,12 +545,7 @@
       ],
     },
     stripe_refunded: {
-      schema: s.object({
-        ok: s.boolean(),
-        data: s.object({ id: s.string(), status: s.string() }).optional(),
-        error_code: s.string().optional(),
-        http_status: s.int().optional(),
-      }),
+      schema: s.ioReply('stripe', 'refund'),
       requireClean: true,
       transitions: [],
     },
@@ -545,253 +559,192 @@
       ],
     },
   })
-  .on('checkout_submitted', ({ state, payload, views, ctx }) => {
-    if (state !== null) return [ctx.fail('duplicate_checkout_init')];
-
-    const risk = views.risk.items[0];
-    if (risk && risk.blocked === 1) return [ctx.fail('buyer_risk_blocked')];
-
-    const timeoutKey = ctx.uuid();
-    const splits = computePlatformSplits(payload.gross_cents, payload.merchants);
-
-    return [
-      ctx.mutate({
-        status: 'awaiting_payment',
-        buyer: {
-          account_id: payload.buyer_account_id,
-          email: payload.buyer_email,
-          tax_ref: payload.buyer_tax_ref,
-        },
-        escrow: {
-          psp_intent_id: '',
-          currency: 'USD',
-          gross_cents: payload.gross_cents,
-          splits,
-          receipt_blob: payload.invoice_pdf_blob,
-        },
-        approval_gate: null,
-        pending_timeout_key: timeoutKey,
-        meta: { last_corr_id: ctx.corrId },
-      }),
-      ctx.send(
-        'ledger.reserve',
-        { order_id: payload.order_id, amount_cents: payload.gross_cents },
-        {
-          replyTo: ctx.self('ledger_reserved'),
+  .handlers({
+    checkout_submitted: ({ state, payload, views, ctx }) => {
+      if (state !== null) return [ctx.fail('duplicate_checkout_init')];
+      if (views.risk.items[0]?.blocked === 1) return [ctx.fail('buyer_risk_blocked')];
+
+      const timeoutKey = ctx.uuid();
+      return [
+        ctx.mutate({
+          status: 'awaiting_payment',
+          buyer: {
+            account_id: payload.buyer_account_id,
+            email: payload.buyer_email,
+            tax_ref: payload.buyer_tax_ref,
+          },
+          escrow: {
+            psp_intent_id: '',
+            currency: 'USD',
+            gross_cents: payload.gross_cents,
+            splits: computePlatformSplits(payload.gross_cents, payload.merchants),
+            receipt_blob: payload.invoice_pdf_blob,
+          },
+          approval_gate: null,
+          pending_timeout_key: timeoutKey,
+          meta: { last_corr_id: ctx.corrId },
+        }),
+        ctx.awaitSend(
+          'ledger.reserve',
+          { order_id: payload.order_id, amount_cents: payload.gross_cents },
+          {
+            replyTo: ctx.self('ledger_reserved'),
+            precondition: { view_fence: views.risk.fence() },
+            cancelKey: timeoutKey,
+            timeoutMs: 30_000,
+            onTimeout: ctx.self('saga_timeout'),
+            timeoutPayload: { phase: 'reserve' },
+          }
+        ),
+      ];
+    },
+    ledger_reserved: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
+      if (!payload.ok) {
+        return [
+          state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+          ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
+          ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'reserve_rejected' }),
+        ];
+      }
+
+      const nextKey = ctx.uuid();
+      return [
+        state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+        ctx.mutate({ ...state, status: 'reserved', pending_timeout_key: nextKey }),
+        ctx.awaitIo('stripe', 'create_intent', { amount: state.escrow.gross_cents, currency: 'USD' }, {
+          replyTo: ctx.self('stripe_intent_ready'),
           cancelKey: timeoutKey,
-          precondition: {
-            view_fence: {
-              view_id: 'buyer_risk_profile',
-              params: { account_id: payload.buyer_account_id },
-              expected_result_sha256: views.risk.result_sha256,
-            },
-          },
-        }
-      ),
-      ctx.send(ctx.self('saga_timeout'), { phase: 'reserve' }, { deliverAt: ctx.ts + 30_000, cancelKey: timeoutKey }),
-    ];
-  })
-  .on('ledger_reserved', ({ state, payload, ctx }) => {
-    if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
-    if (!payload.ok) {
+          cancelKey: nextKey,
+          timeoutMs: 20_000,
+          onTimeout: ctx.self('saga_timeout'),
+          timeoutPayload: { phase: 'intent' },
+        }),
+      ];
+    },
+    stripe_intent_ready: ({ state, payload, views, ctx }) => {
+      if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
+      if (!payload.ok || !payload.data?.id) {
+        return [
+          state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+          ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
+          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+        ];
+      }
+
+      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
+      const highValue = escrow.gross_cents >= 100_000;
+      const flagged = views.risk.items[0]?.manual_review === 1;
+
+      if (highValue || flagged) {
+        const gateId = ctx.uuid();
+        return [
+          state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+          ctx.mutate({
+            ...state,
+            status: 'awaiting_approval',
+            escrow,
+            approval_gate: { gate_id: gateId, reason: highValue ? 'high_value' : 'risk_flag' },
+            pending_timeout_key: gateId,
+          }),
+          ctx.send('topic.escrow_event', {
+            account_id: state.buyer.account_id,
+            kind: 'steward_approval_needed',
+            gate_id: gateId,
+          }),
+          ctx.send(ctx.self('saga_timeout'), { phase: 'approval' }, { deliverAt: ctx.ts + 86_400_000, cancelKey: gateId }),
+        ];
+      }
+
+      const captureKey = ctx.uuid();
       return [
-        ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
-        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'reserve_rejected' }),
+        state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+        ctx.mutate({ ...state, escrow, pending_timeout_key: captureKey }),
+        ctx.awaitIo('stripe', 'capture', { id: payload.data.id, amount_to_capture: escrow.gross_cents }, {
+          replyTo: ctx.self('stripe_captured'),
+          cancelKey: captureKey,
+          timeoutMs: 20_000,
+          onTimeout: ctx.self('saga_timeout'),
+          timeoutPayload: { phase: 'capture' },
+        }),
       ];
-    }
-
-    const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
-    const nextKey = ctx.uuid();
-
-    return [
-      ...cancelPrev,
-      ctx.mutate({ ...state, status: 'reserved', pending_timeout_key: nextKey }),
-      ...awaitReply(ctx, {
-        io: ['stripe', 'create_intent', { amount: state.escrow.gross_cents, currency: 'USD' }],
-        replyTo: ctx.self('stripe_intent_ready'),
-        cancelKey: nextKey,
-        timeoutMs: 20_000,
-        onTimeout: ctx.self('saga_timeout'),
-        timeoutPayload: { phase: 'intent' },
-      }),
-    ];
-  })
-  .on('stripe_intent_ready', ({ state, payload, views, ctx }) => {
-    if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
-    const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
-
-    if (!payload.ok || !payload.data?.id) {
+    },
+    steward_approved: ({ state, payload, ctx }) => {
+      if (!state?.escrow || state.status !== 'awaiting_approval' || !state.approval_gate) {
+        return [ctx.fail('invalid_approval_state')];
+      }
+      if (payload.gate_id !== state.approval_gate.gate_id) {
+        return [ctx.fail('gate_id_mismatch')];
+      }
+      if (payload.decision === 'reject') {
+        return [
+          ctx.cancel(state.approval_gate.gate_id),
+          ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
+          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+          ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'approval_rejected' }),
+        ];
+      }
+
+      const captureKey = ctx.uuid();
       return [
-        ...cancelPrev,
-        ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
+        ctx.cancel(state.approval_gate.gate_id),
+        ctx.mutate({ ...state, status: 'reserved', approval_gate: null, pending_timeout_key: captureKey }),
+        ctx.awaitIo('stripe', 'capture', { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents }, {
+          replyTo: ctx.self('stripe_captured'),
+          cancelKey: captureKey,
+          timeoutMs: 20_000,
+          onTimeout: ctx.self('saga_timeout'),
+          timeoutPayload: { phase: 'capture' },
+        }),
+      ];
+    },
+    stripe_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
+      if (state.status === 'webhook_received') return [];
+      if (!payload.ok || payload.data?.status !== 'succeeded') {
+        return [
+          state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+          ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
+          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+        ];
+      }
+      return [
+        state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+        ctx.mutate({
+          ...state,
+          status: 'captured',
+          pending_timeout_key: null,
+          escrow: { ...state.escrow, splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })) },
+        }),
+        ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
+        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
+      ];
+    },
+    stripe_webhook_captured: ({ state, payload, ctx }) => {
+      if (!state?.escrow) return [ctx.fail('orphan_webhook')];
+      if (state.status !== 'reserved') return [ctx.fail('invalid_webhook_state')];
+      if (
+        ctx.taint === 'untrusted' &&
+        !isValidWebhookReplayWindow(payload.webhook_ts * 1000, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
+      ) {
+        return [ctx.fail('untrusted_webhook_mismatch')];
+      }
+      if (payload.captured_cents !== state.escrow.gross_cents) {
+        return [ctx.fail('webhook_amount_mismatch')];
+      }
+      return [
+        state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
+        ctx.mutate({ ...state, status: 'webhook_received', approval_gate: null, pending_timeout_key: null }),
+      ];
+    },
+    reconcile_webhook: ({ state, payload, ctx }) => {
+      if (!state?.escrow || state.status !== 'webhook_received') return [ctx.fail('invalid_reconcile_state')];
+      if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail('intent_mismatch')];
+      if (payload.decision === 'release') {
+        return [
+          ctx.mutate({ ...state, status: 'failed' }),
+          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+        ];
+      }
+      return [
+        ctx.mutate({
+          ...state,
+          status: 'captured',
+          escrow: { ...state.escrow, splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })) },
+        }),
+        ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
+        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
+      ];
+    },
+    stripe_refunded: ({ payload, ctx }) => {
+      if (!payload.ok) return [ctx.fail(payload.error_code ?? 'stripe_refund_failed')];
+      return [];
+    },
+    saga_timeout: ({ state, payload, ctx }) => {
+      if (!state || state.status === 'captured' || state.status === 'failed') return [];
+      return [
+        ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
         ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
       ];
-    }
-
-    const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
-    const highValue = escrow.gross_cents >= 100_000;
-    const flagged = views.risk.items[0]?.manual_review === 1;
-
-    if (highValue || flagged) {
-      const gateId = ctx.uuid();
-      return [
-        ...cancelPrev,
-        ctx.mutate({
-          ...state,
-          status: 'awaiting_approval',
-          escrow,
-          approval_gate: {
-            gate_id: gateId,
-            reason: highValue ? 'high_value' : 'risk_flag',
-          },
-          pending_timeout_key: gateId,
-        }),
-        ctx.send('topic.escrow_event', {
-          account_id: state.buyer.account_id,
-          kind: 'steward_approval_needed',
-          gate_id: gateId,
-        }),
-        ctx.send(ctx.self('saga_timeout'), { phase: 'approval' }, { deliverAt: ctx.ts + 86_400_000, cancelKey: gateId }),
-      ];
-    }
-
-    const captureKey = ctx.uuid();
-    return [
-      ...cancelPrev,
-      ctx.mutate({ ...state, escrow, pending_timeout_key: captureKey }),
-      ...awaitReply(ctx, {
-        io: ['stripe', 'capture', { id: payload.data.id, amount_to_capture: escrow.gross_cents }],
-        replyTo: ctx.self('stripe_captured'),
-        cancelKey: captureKey,
-        timeoutMs: 20_000,
-        onTimeout: ctx.self('saga_timeout'),
-        timeoutPayload: { phase: 'capture' },
-      }),
-    ];
+    },
   })
-  .on('steward_approved', ({ state, payload, ctx }) => {
-    if (!state?.escrow || state.status !== 'awaiting_approval' || !state.approval_gate) {
-      return [ctx.fail('invalid_approval_state')];
-    }
-    if (payload.gate_id !== state.approval_gate.gate_id) {
-      return [ctx.fail('gate_id_mismatch')];
-    }
-
-    const cancelGate = [ctx.cancel(state.approval_gate.gate_id)];
-
-    if (payload.decision === 'reject') {
-      return [
-        ...cancelGate,
-        ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
-        ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'approval_rejected' }),
-      ];
-    }
-
-    const captureKey = ctx.uuid();
-    return [
-      ...cancelGate,
-      ctx.mutate({
-        ...state,
-        status: 'reserved',
-        approval_gate: null,
-        pending_timeout_key: captureKey,
-        meta: state.meta,
-      }),
-      ...awaitReply(ctx, {
-        io: ['stripe', 'capture', { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents }],
-        replyTo: ctx.self('stripe_captured'),
-        cancelKey: captureKey,
-        timeoutMs: 20_000,
-        onTimeout: ctx.self('saga_timeout'),
-        timeoutPayload: { phase: 'capture' },
-      }),
-    ];
-  })
-  .on('stripe_captured', ({ state, payload, ctx }) => {
-    if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
-    if (state.status === 'webhook_received') return [];
-    const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
-
-    if (!payload.ok || payload.data?.status !== 'succeeded') {
-      return [
-        ...cancelPrev,
-        ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
-        ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-      ];
-    }
-
-    return [
-      ...cancelPrev,
-      ctx.mutate({
-        ...state,
-        status: 'captured',
-        pending_timeout_key: null,
-        escrow: {
-          ...state.escrow,
-          splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })),
-        },
-      }),
-      ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
-      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
-    ];
-  })
-  .on('stripe_webhook_captured', ({ state, payload, ctx }) => {
-    if (!state?.escrow) return [ctx.fail('orphan_webhook')];
-    if (state.status !== 'reserved') return [ctx.fail('invalid_webhook_state')];
-    const webhookMs = payload.webhook_ts * 1000;
-    if (
-      ctx.taint === 'untrusted' &&
-      !isValidWebhookReplayWindow(webhookMs, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
-    ) {
-      return [ctx.fail('untrusted_webhook_mismatch')];
-    }
-    if (payload.captured_cents !== state.escrow.gross_cents) {
-      return [ctx.fail('webhook_amount_mismatch')];
-    }
-
-    return [
-      ...(state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : []),
-      ctx.mutate({
-        ...state,
-        status: 'webhook_received',
-        approval_gate: null,
-        pending_timeout_key: null,
-      }),
-    ];
-  })
-  .on('reconcile_webhook', ({ state, payload, ctx }) => {
-    if (!state?.escrow || state.status !== 'webhook_received') return [ctx.fail('invalid_reconcile_state')];
-    if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail('intent_mismatch')];
-    if (payload.decision === 'release') {
-      return [
-        ctx.mutate({ ...state, status: 'failed' }),
-        ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-      ];
-    }
-    return [
-      ctx.mutate({
-        ...state,
-        status: 'captured',
-        escrow: {
-          ...state.escrow,
-          splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })),
-        },
-      }),
-      ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
-      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
-    ];
-  })
-  .on('stripe_refunded', ({ payload, ctx }) => {
-    if (!payload.ok) return [ctx.fail(payload.error_code ?? 'stripe_refund_failed')];
-    return [];
-  })
-  .on('saga_timeout', ({ state, payload, ctx }) => {
-    if (!state || state.status === 'captured' || state.status === 'failed') return [];
-    return [
-      ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
-      ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
-    ];
-  })
-  .subscribes('topic.fraud_flagged', ({ state, ctx }) => {
-    if (!state?.escrow || state.status === 'failed') return [];
-    return [
-      ctx.cancelSelfCorr(state.meta.last_corr_id),
-      ctx.mutate({ ...state, status: 'disputed', approval_gate: null, pending_timeout_key: null }),
-      ...(state.escrow.psp_intent_id
-        ? [ctx.io('stripe', 'refund', { payment_intent: state.escrow.psp_intent_id }, ctx.self('stripe_refunded'))]
-        : []),
-      ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-    ];
+  .subscribes({
+    'topic.fraud_flagged': {
+      schema: s.object({}),
+      handle: ({ state, ctx }) => {
+        if (!state?.escrow || state.status === 'failed') return [];
+        return [
+          ctx.cancelSelfCorr(state.meta.last_corr_id),
+          ctx.mutate({ ...state, status: 'disputed', approval_gate: null, pending_timeout_key: null }),
+          state.escrow.psp_intent_id &&
+            ctx.io('stripe', 'refund', { payment_intent: state.escrow.psp_intent_id }, ctx.self('stripe_refunded')),
+          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+        ];
+      },
+    },
   })
-  .upcastState(
-    1,
-    s.object({
-      status: s.enum(['awaiting_payment', 'reserved', 'captured', 'disputed', 'failed']),
-      buyer_id: s.string(),
-      buyer_email: s.string().pii(),
-    }),
-    (old) => ({
-      status: old.status,
-      buyer: { account_id: old.buyer_id, email: old.buyer_email, tax_ref: 'LEGACY' },
-      escrow: null,
-      approval_gate: null,
-      pending_timeout_key: null,
-      meta: { last_corr_id: 'migrated_v1' },
-    })
-  )
-  .upcastSignal(
-    'checkout_submitted',
-    1,
-    s.object({ order_id: s.string(), buyer_id: s.string(), gross_cents: s.int() }),
-    (old) => ({
-      order_id: old.order_id,
-      buyer_account_id: old.buyer_id,
-      buyer_email: 'legacy@invalid',
-      buyer_tax_ref: 'LEGACY',
-      gross_cents: old.gross_cents,
-      merchants: [{ merchant_id: 'default', bps: 10_000 }],
-      invoice_pdf_blob: null,
-    })
-  )
   .fixtures((f) => [
     f.turn({
       name: 'high_value_parks_at_approval_gate',
       golden: true,
       state: {
         status: 'reserved',
         buyer: { account_id: 'acct_9', email: 'a@b.com', tax_ref: 'TX-1' },
         escrow: {
           psp_intent_id: '',
           currency: 'USD',
           gross_cents: 150_000,
           splits: [{ merchant_id: 'm_1', share_cents: 142_500, fee_bps: 500 }],
           receipt_blob: null,
         },
         approval_gate: null,
         pending_timeout_key: 't_old',
         meta: { last_corr_id: 'corr_1' },
       },
       message: 'stripe_intent_ready',
       payload: { ok: true, data: { id: 'pi_999', client_secret: 'sk_test_999' } },
-      prefetched: { risk: { items: [], view_sha256: 'sha_v1', result_sha256: 'res_v1' } },
+      prefetched: { risk: { items: [] } },
       expectEffects: [
         { kind: 'Cancel' },
         { kind: 'Mutate' },
         { kind: 'Send', target: 'topic.escrow_event' },
         { kind: 'Send' },
       ],
     }),
   ])
   .build();
```

No. There were **4 critical bugs and contract breaks** remaining across both documents:

1. **`timeoutKey` ReferenceError & duplicate key in `escrow_order.ts`:** The previous patch accidentally retained `cancelKey: timeoutKey` inside `ledger_reserved` where `timeoutKey` is out of scope.
2. **Malformed webhook injection in `scenarios/escrow_e2e.ts`:** `t.injectWebhook('stripe', ...)` omitted `{ data: { object: { ... } } }`, which would fail the `$.data.object.*` JSONPath mapper in `resources/stripe.ts`.
3. **Missing `['null', 'reserved']` transition in `ledger.ts`:** Initial state is `null`; without `['null', 'reserved']`, Engine's `(pre_state?.status ?? 'null') -> next_state.status` check rejects turn commit with `E_CONTRACT_VIOLATION`.
4. **Phantom `notify.dispatch` in causal trace & missing `TopicMessages` in `contracts.d.ts`:** `escrow_order` emits `topic.escrow_event`, but the demo trace reported `notify.dispatch` (an uncalled message), and `contracts.d.ts` lacked `TopicMessages`.

Here are the exact diffs closing those remaining gaps.

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -274,6 +274,7 @@
     reserve: {
       schema: s.object({ order_id: s.string(), amount_cents: s.int() }),
       requireClean: true,
       transitions: [
+        ['null', 'reserved'],
         ['open', 'reserved'],
         ['open', 'open'],
       ],
@@ -334,14 +334,6 @@
   .stateless() // Zero SQLite `cells` row; `ctx.mutate` does not exist on type `ctx`
   .rights(['io:slack.post_message'])
   .messages({
-    dispatch: {
-      schema: s.object({
-        account_id: s.ref('buyer_profile'),
-        kind: s.string(),
-        gate_id: s.string().optional(),
-      }),
-      requireClean: true,
-    },
     slack_ack: {
       schema: s.ioReply('slack', 'post_message'),
       requireClean: true,
@@ -349,13 +341,6 @@
   })
   .handlers({
-    dispatch: ({ payload, ctx }) => {
-      const channel = payload.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
-      const text = payload.gate_id
-        ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
-        : `[${payload.kind}] acct=${payload.account_id}`;
-      return [ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack'))];
-    },
     slack_ack: ({ payload, ctx }) => {
       if (!payload.ok || !payload.data?.ok) return [ctx.fail(payload.error_code ?? 'slack_post_failed')];
       return [];
@@ -375,9 +360,9 @@
   .fixtures((f) => [
     f.turn({
       name: 'approval_notice_emits_io',
       golden: true,
       state: null,
-      message: 'dispatch',
+      message: 'topic.escrow_event',
       payload: { account_id: 'acct_1', kind: 'steward_approval_needed', gate_id: 'g_1' },
       expectEffects: [{ kind: 'Io' }],
     }),
@@ -613,8 +598,6 @@
         state.pending_timeout_key && ctx.cancel(state.pending_timeout_key),
         ctx.mutate({ ...state, status: 'reserved', pending_timeout_key: nextKey }),
         ctx.awaitIo('stripe', 'create_intent', { amount: state.escrow.gross_cents, currency: 'USD' }, {
           replyTo: ctx.self('stripe_intent_ready'),
-          cancelKey: timeoutKey,
           cancelKey: nextKey,
           timeoutMs: 20_000,
           onTimeout: ctx.self('saga_timeout'),
@@ -744,10 +727,14 @@
     t.drain({ holdIo: [['stripe', 'capture']] });
     t.injectWebhook('stripe', {
-      id: 'pi_wh_1',
-      amount_received: 12_000,
       created: Math.floor(t.nowMs() / 1000),
-      metadata: { scope_key: 'tenant_acme', order_id: 'ord_wh' },
+      data: {
+        object: {
+          id: 'pi_wh_1',
+          amount_received: 12_000,
+          metadata: { scope_key: 'tenant_acme', order_id: 'ord_wh' },
+        },
+      },
     });
     t.drain();
     t.assertCell('escrow_order', 'ord_wh', (s) => s?.status === 'webhook_received');
@@ -813,11 +800,14 @@
   export interface CellMessages {
     'buyer_profile.upsert': { account_id: string; blocked: boolean; manual_review: boolean; tier: 'standard' | 'vip' };
     'ledger.reserve': { order_id: string; amount_cents: number };
     'ledger.commit': { order_id: string; settled_cents: number };
     'ledger.release': { order_id: string };
-    'notify.dispatch': { account_id: string; kind: string; gate_id?: string };
     'escrow_order.ledger_reserved': { hold_id: string; ok: boolean };
     'escrow_order.stripe_webhook_captured': { order_id: string; psp_intent_id: string; captured_cents: number; webhook_ts: number };
     'escrow_order.stripe_refunded': { ok: boolean; data?: { id: string; status: string }; error_code?: string; http_status?: number };
   }
+  export interface TopicMessages {
+    'topic.escrow_event': { account_id: string; kind: string; gate_id?: string };
+    'topic.fraud_flagged': Record<string, never>;
+  }
   export interface IoOperations {
@@ -888,2 +878,2 @@
  3    escrow_order:ord_900.ledger_reserved     committed  2      16
  4    escrow_order:ord_900.stripe_intent_ready committed  3      15
- 5    notify.dispatch                          committed  -      8
+ 5    notify:topic.escrow_event                committed  -      8
  6    notify.slack_ack                         committed  -      5
```

