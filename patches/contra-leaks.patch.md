```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -28,15 +28,17 @@
 ### Layer Dependency (Strict, Never Fused)
 
 ```text
-Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers)
+Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
     ↓ calls
-Governance (verify, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
+Governance (verify Stages 1-6, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, and zero build-tooling state. The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile`; `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. Optional headless read-projection framing (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`) sits behind a strict host-only module inside `packages/cli` (`up` RPC server / privileged host CLI under `capcli` UID—never imported or executed by unprivileged `agent` RPC clients); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. Headless read-projection framing (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`) sits strictly inside a host-only module in `packages/cli`; `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
 
 ### Threat Model (Two Isolation Zones)
 
 **Adversary:** Buggy or malicious handler code; autonomous agent with workspace write access; prompt-injected untrusted data.
 
 1. **Worker Execution Boundary (per turn):**
-   - Engine spawns a cold pre-bundled Bun `.js` subprocess (`bun run`, `stdin` JSON → `stdout` JSON, `stderr` logs) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks. AST bans act as static hygiene; hard isolation derives from outer OS confinement, zero ambient secrets, and Engine validation of `Effect[]`.
+   - Engine spawns a cold pre-bundled `.js` worker subprocess via `BUN_BE_BUN=1 <self_exe> run` (`stdin` JSON → `stdout` JSON, `stderr` logs—requiring zero external `bun` install and loading zero host code) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks. AST bans act as static hygiene; hard isolation derives from outer OS confinement, zero ambient secrets, and Engine validation of `Effect[]`.
    - Host OS confinement (FS, network, cgroups) is strictly delegated to the outer OS/container boundary (`status` reports `isolation: host-confined | cooperative`).
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
    - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed).
-   - Agents interact with live state strictly via `capcli` RPC over `.capcli/public/capcli.sock` (authenticated via `Permit` token; optional OS peer-UID check via `Bun.listen` + `bun:ffi` `SO_PEERCRED` on Linux). Host `verify`/`apply` RPC calls canonicalize every worktree path via `lstat`/`O_NOFOLLOW`, reject symlinks and path escapes outside `<worktree>` and `.capcli/public/`, and never load user code into host processes.
+   - Agents interact with live state strictly via `capcli` RPC over `.capcli/public/capcli.sock` (authenticated via `Permit` token, with mandatory OS peer-UID enforcement via `SO_PEERCRED` on Linux). Host `verify`/`apply` RPC calls canonicalize and snapshot-copy every worktree path via `lstat`/`O_NOFOLLOW` before read, reject symlinks, hardlinks, and path escapes outside `<worktree>` and `.capcli/public/`, and never load user code into host processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -60,29 +62,30 @@
 handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint, corr_id, epoch, partition_key})
   → Effect[]
 ```
 
-- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined`, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
+- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
 - **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(...)|stateless()|singleton().limits(...).schemaVer(n).state(s.object(...)).indexes([...]).rights([...]).messages({...}).on(...).subscribes(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) with explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
 - **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.ts`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
-- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
+- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
   - Single-file: `cells/<id>.ts` exporting `{ manifest, handle, fixtures }` via `cell(...).build()` (or direct exports).
   - Flat directory: `cells/<id>/` (`index.ts` calling `cell(...).build()`, split pure files in `src/`, and `fixtures/`). Nested sub-cells and separate hand-maintained `cell.manifest` JSON files forbidden.
   - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
 - **One Storage Model (`JSON` + Expression Indexes):**
-  - Stateful `CellInstance`s (`partitioned(partition_by)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
+  - Stateful `CellInstance`s (`partitioned(partition_by)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `dedup_keys` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
   - Multi-row invariants lift `partition_key` to the invariant boundary (e.g., `ledger_id`) inside one JSON document.
   - Fast relational lookups declare inline `.index()` tags on `s.*` fields or bulk `.indexes([...])` JSON path tuples (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
   - `@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, semantic fence projection (`π_sync` vs `π_render`), and code-derived ontology generation uniformly.
 - **Manifest & Lifecycle:**
-  - The extracted `manifest` declares `schema_ver` (default `1`; `> 1` requires complete `1..schema_ver-1` upcasters), `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `(signal.payload, scope_key, state)` where `state` is `null` if unhydrated), `messages` (`schema`, `prefetch?`, `require_clean?`, `require_right?`, `transitions?`, `on_expired_dedup?: reject | allow`), `subscribes[]` (supporting optional `transitions?`, `require_clean?`), `required_rights[]`, `turn_budget_ceiling?` (per-`corr_id` recursion cap), `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`). Declared `transitions` (`['null' | status, next_status]`) are runtime-enforced by `Engine` at turn commit.
-  - Optional pure exports `upcastState(old_ver, old_schema, fn)` and `upcastSignal(msg, old_ver, old_schema, fn)` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` atomically during `apply`, executed strictly inside Engine's cold pre-bundled `bun run` subprocess boundary (zero host-process execution of user JS).
+  - The extracted `manifest` declares `schema_ver` (default `1`; `> 1` requires complete `1..schema_ver-1` `upcastState` steps and `upcastSignal` for every message whose schema changed), `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `messages` (`schema`, `prefetch?` as `View` + param bindings from `(signal.payload, state)` with `:scope_key` injected exclusively from `ctx.scopeKey`, `require_clean?`, `require_right?`, `transitions?`), `subscribes[]` (supporting optional `transitions?`, `require_clean?`), `required_rights[]`, `turn_budget_ceiling?` (per-`corr_id` recursion cap), `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`). Declared `transitions` (`['null' | status, next_status]`) are runtime-enforced by `Engine` at turn commit.
+  - Optional pure exports `upcastState(old_ver, old_schema, fn)` and `upcastSignal(msg, old_ver, old_schema, fn)` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` during `apply`: `apply` pauses `up` dispatch, evaluates batched transforms in cold `BUN_BE_BUN=1` subprocesses outside the SQLite write lock, and commits all upgraded rows atomically inside `< 50 ms` `BEGIN IMMEDIATE` CAS (asserting unchanged `state_epoch`).
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
   - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler/upcast LOC (excluding `fixtures`), `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` declared outbound `required_rights`.
-  - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `awaitReply()` helpers over these primitives.
+  - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `awaitReply()` helpers over these primitives.
 
 ### 1.2 `Signal` (Unified Causal Message)
 
-**14 fields, frozen:**
+**15 fields, frozen:**
 
 | Field | Purpose |
 |---|---|
 | `id` | Signal identity |
 | `target` | Route (`<cell>[:<partition_key>].<msg>`, `topic.<name>`, or `io.<resource>.<op>`); if `:<partition_key>` omitted on a partitioned `Cell`, resolved from `payload[manifest.partition_by]` |
 | `payload_ref` | Payload or `blob://sha256` |
 | `permit_id` | Edge/origin `Permit` identity |
+| `root_id` | Originating `root_id` for budget-pool attribution |
 | `scope_key` | First-class tenant/isolation partition key |
 | `corr_id` | Causal correlation ID |
 | `causation_id` | Causal parent |
@@ -94,25 +97,25 @@
 | `priority` | `CONTROL \| OPS \| WORK` |
 | `schema_ver` | Message schema version (`≥ 1`) |
 | `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate |
+| `taint` | Effective provenance (`clean \| untrusted`) propagated monotonically from `Permit` / `cells.taint` |
 
-`dedup_keys` records `idempotency_key`s for **`committed` turns only** per `(cell_type, scope_key, partition_key)` within bounded TTL (`dedup_ttl_ms`, default 7d; post-expiry controlled by `on_expired_dedup`)—failed/DLQ turns never poison replay dedup. Child `Send`s and `Io` replies strictly inherit parent `Signal.permit_id` (preserving `principal`, `rights`, and `taint`) and `ctx.scope_key`; cross-scope `Send` requires `Permit.scope_key = '*'`. `Cell`s pass `blob://sha256` opaquely while CLI/`Io` stream bytes directly to/from SQLite `blobs` so worker `stdin → stdout` stays compact JSON.
+`dedup_keys` provides bounded-window idempotency (`dedup_ttl_ms`, default 7d, re-accepting after TTL expiry; lifetime uniqueness belongs in `Cell` state) for **`committed` turns only** per `(cell_type, scope_key, partition_key)`—failed/DLQ turns never poison replay dedup. Child `Send`s and `Io` replies inherit `root_id`, `scope_key`, and monotonic `taint`, authorize against the emitting `Cell`'s verified `manifest.required_rights` (never requiring callers to hold downstream rights), and pre-reserve 1 budget unit on `Io` dispatch so `Io` completion turns and already-queued `Cell` continuation timers never stall on leaf `Permit` exhaustion/expiry (`root_id` revocation still cancels everything). Cross-scope `Send` requires root `Permit.scope_key = '*'`. `Cell`s pass `blob://sha256` opaquely while CLI/`Io` stream bytes directly to/from SQLite `blobs` so worker `stdin → stdout` stays compact JSON.
 
-Optional UX metadata (`intent`, `triggered_by_skill`, harness session markers) is carried from Surface/Governance into `journal.actor_meta_json`, never required on Engine `Signal`s.
+Optional opaque audit metadata (`audit_meta_json`) passed by `Surface`/`Governance` records directly to `journal.audit_meta_json`; `Engine` never inspects, validates, or requires UX/skill/harness keys.
 
 ### 1.3 `Effect` (Closed Commit Result — 5 Effects, Frozen)
 
 Every `Cell` turn returns an ordered array drawn strictly from 5 closed variants executed atomically inside one `BEGIN IMMEDIATE`:
 
 | Effect | Commit Semantics |
 |---|---|
 | `Mutate(next_state \| delete)` | Writes `cells.json_state`, stamps `cells.taint` (`untrusted` if `ctx.taint === 'untrusted'`, or `'clean'` on `clean` `require_clean` sanitization), and bumps `state_epoch` (or sets `deleted_at` tombstone) |
 | `Send(target, payload, deliver_at?, reply_to?, cancel_key?, dedup_key?)` | Enqueues child `Signal`(s) (1:1 command or 1:N `subscribes[]` fan-out) |
-| `Cancel(cancel_key \| corr_id)` | Cancels queued `Signal`s matching `cancel_key` or `corr_id` (`status = 'cancelled'`) |
+| `Cancel(cancel_key \| self_corr_id)` | Cancels queued `Signal`s strictly within the emitting `(cell_type, scope_key, partition_key)` matching `cancel_key` or `corr_id` (`status = 'cancelled'`) |
 | `Io(resource_id, op, request, reply_to)` | Stages async HTTP(S) request into `io_outbox`; Host executes outside DB txn and posts canonical closed reply `{ ok, data?, error_code?, http_status? }` to `reply_to` |
 | `Fail(terminal_reason)` | Skips retries, settles turn immediately to `dlq` |
 
-**Contract Enforcement:** Commit fails (`exit 2: E_CONTRACT_VIOLATION`) unless `executed_rights ⊆ manifest.required_rights ∩ permit.rights`. `Send` targeting `ctx.self(<msg>)` on the same `(cell_type, scope_key, partition_key)` instance is implicitly self-authorized and omitted from `required_rights`.
+**Contract Enforcement:** Commit fails (`exit 2: E_CONTRACT_VIOLATION`) unless `executed_rights ⊆ manifest.required_rights`. Edge ingress checks `Permit.rights[]` against the ingress target only. `Send` targeting `ctx.self(<msg>)` on the same `(cell_type, scope_key, partition_key)` instance is implicitly self-authorized and omitted from `required_rights`.
 
 ### 1.4 `Permit` (Unified Authority Token)
 
 Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Host Edge and bind to a `Permit` row:
 
 ```sql
 permits(id, root_id, token_hash, principal, taint, scope_key,
-        rights_json, turn_budget, paused_until, expires_at, revoked_at)
+        rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)
 ```
 
 - **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
 - **`principal: human | agent | system`:**
-  - `human`: authenticated via `root.key`/TTY; clean taint; clears `approve:*` rights and `pending_applies`.
+  - `human`: authenticated strictly via local `root.key` (readable only under `capcli` UID), explicit root `--permit <token>`, or Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY over `capcli.sock`); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key`; bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on mutating CLI `emit`.
   - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks, bound via `webhook_resource`).
 - **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256). `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `view:<id>`, `io:<resource_id>[.<op>]`, `secret:<vault_ref>`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`).
-- **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target or schema field marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`) unless transformed or approved by a `clean` principal; `Cell`s never self-launder `untrusted` taint onto child `Send`s.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Host `Io` credential attachment internally.
+- **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`); `untrusted` `Mutate` marks `cells.taint = 'untrusted'`, forcing `ctx.taint = 'untrusted'` on subsequent turns until a `clean` `Permit` executes a `require_clean: true` message that commits `Mutate` (resetting `cells.taint = 'clean'`).
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. CLI `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
 - **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued ingress/leaf `Signal`s settle as `cancelled_revoked` (in-flight `Io` replies and `Cell` continuation timers remain governed by `root_id` revocation).
 
 ### 1.5 `View` (Unified Scoped Read-Only Projection) & Static Registry
 
-- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Engine auto-binds omitted optional SQL named parameters (e.g., `:cursor`) to `null` and probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL.
-- **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
-- **Keyed Row Identity:** `views/*.sql` (including embedded defaults) declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (key domain), optional `-- @priority <col>` (must lead `ORDER BY` and derive solely from non-`@volatile`, non-`@noise` columns), and optional `-- @fence-cols <csv>` (default: all semantic columns). `verify` Stage 4 forbids projecting `@secret` columns (`E_VERIFY_VIEW`), classifies SQLite metadata columns (`state_epoch`, `last_ts`) as `@volatile`, and emits an ordered closed column schema (type, class, `key`, `priority`) for every `View` into `registry.json`.
-- **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
-- **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, view_cas, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, `view_cas` is the view-local short JCS SHA-256 over $\pi_{\text{cas}}$ (semantic + `@volatile` columns + `pagination`, stripping `@noise`, decoupled from global `write_seq`), and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` exposes opaque `getViewSnapshotCache` / `lookupViewFenceCache` / `putViewSnapshotCache` read-cache accessors (`sync_key`, `meta_json` + `payload_bytes` BLOB, zero codec/token knowledge).
+- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Non-pagination named SQL params are **required** (`exit 2` if omitted) unless annotated `-- @optional <param>` (bound to `null`); `:cursor` (and `:cursor_priority` when `-- @priority` is declared) auto-bind to `null`. Probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL.
+- **Mandatory `:scope_key` Binding:** Overwritten unconditionally at `PREPARE` time from `Permit`/`ctx.scopeKey` (`(:scope_key = '*' OR scope_key = :scope_key)`, ignoring any `scope_key` inside caller JSON params) against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
+- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (key domain), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
+- **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` operational `inspect` views (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
+- **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
 - **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
 ## 2. Storage, Execution & Lifecycle
 
 ### 2.1 One File: `capcli.db`
 
 All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections).
 
 | Table | Purpose & Closed Statuses |
 |---|---|
-| `cells` | `PRIMARY KEY (cell_type, scope_key, partition_key)` — `(schema_ver, state_epoch, json_state, status [active\|paused\|quarantined\|retired\|deleted], paused_until, retired_at, deleted_at, last_ts)` + expression indexes |
-| `signals` (+`dedup_keys`) | `(id, target, payload_ref, permit_id, scope_key, corr_id, causation_id, reply_to, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, attempts, leased_until, status [queued\|leased\|committed\|cancelled\|cancelled_revoked\|expired\|dlq\|ambiguous])`. Atomic claim via `UPDATE ... RETURNING *`; partial unique index on `(target, scope_key, idempotency_key) WHERE status IN ('queued','leased')`. |
+| `cells` | `PRIMARY KEY (cell_type, scope_key, partition_key)` — `(schema_ver, state_epoch, taint [clean\|untrusted], json_state, status [active\|paused\|quarantined\|retired\|deleted], paused_until, retired_at, deleted_at, last_ts)` + expression indexes |
+| `signals` (+`dedup_keys`) | `(id, target, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, reply_to, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status [queued\|leased\|committed\|cancelled\|cancelled_revoked\|expired\|dlq\|ambiguous])`. Atomic claim via `UPDATE ... RETURNING *`; canonicalized target partial unique index on `(target, scope_key, idempotency_key) WHERE status IN ('queued','leased')`. |
 | `io_outbox` | `(id, signal_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status [pending\|in_flight\|done\|ambiguous\|failed])` |
 | `blobs` | `(sha256, bytes, mime, created_at)` — strictly in SQLite (`max_upload_bytes: 10 MB`, `allowed_mime`). Zero filesystem blob files. |
 | `blob_refs` | `(sha256, scope_key, ref_kind, ref_id)` |
-| `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, turn_budget, paused_until, expires_at, revoked_at)` |
-| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, actor_meta_json {actor, intent?, triggered_by_skill?, harness_session?}, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
-| `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Governance deployment gate |
-| `runtime_meta` | `(id = 1, write_seq INTEGER)` — Single-row monotonic counter incremented inside every `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, `permits`, and `pending_applies`. |
-| `view_snapshot_cache` | `(scope_key, authz_hash, view_sha256, params_hash, sync_key, result_sha256, view_cas, meta_json, payload_bytes, last_used_at)` — Non-authoritative bounded opaque-`BLOB` read-baseline ring (indexed on `(scope_key, authz_hash, sync_key)`); excluded from `world_sha256` and `data export --scrubbed`, GC'd by Lifecycle Owner, wiped atomically on `apply` and `data restore`. |
+| `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
+| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
+| `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
+| `runtime_meta` | `(id = 1, write_seq INTEGER, active_bundle_sha TEXT)` — Single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
@@ -183,24 +186,24 @@
 
 ### 2.3 One Lifecycle Owner
 
-One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, `view_snapshot_cache` bounded-ring eviction + `apply`/`restore` wipe, rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`).
+One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its `.capcli/private/surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
 
 ### 2.4 Privacy
 
 **Three named guards, one owner (`assert_no_vault_leak` + `redact_secrets` + `synthesize_pii`):**
 - **`assert_no_vault_leak()`** — Resolved Host Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On raw Vault credential leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`).
-- **`redact_secrets()`** — Schema `@secret` fields + key wildcards (`*token*`, `*secret*`, `*password*`, `*key*`) + auth headers masked to `"[REDACTED]"` at `journal` insert, `Io` response ingress, and `π_render` (`inspect`/`query` output); `@secret` fields in Surface `@dyffr/codec` hash via Host `dyffr_hmac.key` in `π_sync` and mask in `π_render`.
+- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Host `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
 - **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `data trace --to-cell|--to-scenario`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
 
 ### 2.5 Dispatch & Execution Physics
 
-**Admission vs Pre-Turn Gate:** Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, active-signal + `dedup_keys` idempotency (returning no-op `exit 0, state_modified: false` on hit without double-debiting), `precondition.view_fence` window/visibility, `corr_id` `turn_budget_ceiling`, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit`, `turn_budget_ceiling`, and `precondition` asynchronously before executing the turn.
+**Admission vs Pre-Turn Gate:** Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, active-signal + `dedup_keys` idempotency (returning no-op `exit 0, state_modified: false` on hit without double-debiting), `precondition.expected_epoch` (fail-fast `E_STALE_FENCE`), `precondition.view_fence` window/visibility, `corr_id` `turn_budget_ceiling`, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit` / `root_id`, `turn_budget_ceiling`, and `precondition` atomically at Pre-Turn Gate before executing the turn.
 
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
-3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
+3. Spawn pure pre-bundled Bun subprocess (`BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
 4. Validate output schemas (Host zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
 **Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
@@ -225,18 +228,18 @@
 ### 2.7 Migrate & OCC
 
 - `migrate(vN → vN+1)` bumps `schema_ver`. Pure `upcastState` and `upcastSignal` upgrade stored `cells` and queued `Signal`s atomically during `apply`. Pending approval `Signal`s with stale `expected_epoch` or `view_fence` settle as `expired` (`E_CAS_DRIFT`).
 - **Forward-only recovery:** Rollback = re-apply prior `bundle_sha256` or `data restore <snap_id>`.
-- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, expected_view_cas?, window?: { key_domain?, after_key?, cut_key?, fields? } }`. Admission Gate checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_domain` matches target `Cell`) or the unique matching `s.ref(<key_domain>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate verifies `expected_result_sha256` against $\pi_{\text{sync}}$, `expected_view_cas` (when set) against view-local `view_cas`, and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
+- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_domain` matches target `Cell`) or the unique matching `s.ref(<key_domain>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
 - `apply` checks `base_bundle_sha` CAS (`v1` = CAS only; `v2` adds `edit_locks`).
 
 ### 2.8 Host `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
 
 *(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), `sim` mode (`sandbox | mock | dry-run | prod-only` + inline mock stubs or `capcli.db` `journal` replay), and optional `webhook` (`signature_header`, `hmac_sha256 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key | scope_key_from`, `partition_key_from?`, `payload_map?` pure JSONPath extraction into the target closed message schema, `permit_id` stamped `taint: untrusted`).
-- **Request & Wire-Edge Security:** `Io.request` supplies a relative `path` joined strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`), optional `query`/`headers`/`body`/`blob_ref`. Execution follows: `1. Call quota & turn_budget check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & scrub raw secrets (exit 5 on leak)`.
-- **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried). `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
-- **Webhook HTTP Edge (`up`):** Returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`method`, `path` template with `:param` substitution, `delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), optional fallback mock stubs (`simMocks`), and optional `webhook` (`signature_header`, `hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key | scope_key_from`, `partition_key_from?`, `payload_map?` pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`) lives in runtime `system.manifest` / `up` flags, and webhook `Permit`s (`taint: untrusted`) bind dynamically in `capcli.db` via `permit grant --webhook <resource_id>`—keeping mutable DB IDs and environment modes out of `bundle_sha256`.
+- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver binds `:param` URL segments and query/JSON body fields from `req_payload`, joining relative `path` strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak (exit 5 on leak)`.
+- **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried). `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
+- **Webhook HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
 
 ### 2.9 Snapshots, Backup & Restore
@@ -267,16 +270,16 @@
 
 ```text
 workspace/
-├── system.manifest                  # capcli_version pin, env pin, Vault backend (env | vault_cmd | host store), scale caps
-├── tsconfig.json                    # GENERATED strict TS config resolving @capcli/sdk & @capcli/contracts to .capcli/public/sdk/
+├── system.manifest                  # capcli_version pin, env pin, sim mode, Vault backend (env | vault_cmd | host store), scale caps
+├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify --surface` checks drift)
 ├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
 ├── cells/                           # [lazy]
 │   ├── <cell_id>.ts                 # Single-file TypeScript Cell (fluent cell() chain)
 │   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
 │       ├── index.ts                 # cell().build() entrypoint exporting { manifest, handle, fixtures }
 │       ├── src/                     # Split pure handlers + schemas (@pii/@secret tags)
 │       └── fixtures/                # Unit + regression traces (golden: true markers)
 ├── resources/<resource_id>.ts       # [lazy] Typed resource() Io spec + pinned OpenAPI lock + optional fallback simMocks
-├── views/                           # [lazy overrides; defaults served from embedded engine views]
+├── views/                           # [lazy overrides; defaults shipped by Surface/CLI]
 │   ├── overview.sql                 # Default: active cells/io/dlq, stale targets (:scope_key bound)
 │   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
 │   ├── diagnostic_trace.sql         # Default forensic causal walk
@@ -284,7 +287,7 @@
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
 └── .capcli/                         # HOST-OWNED
-    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, keys/, snapshots/
+    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, surface_sync.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
@@ -306,8 +309,8 @@
 - **Affordances:** Present on `exit 0` only; includes `risk`; absence alters no exit or payload byte. Never embeds bearer tokens or `permit_id` values in `--permit` arguments.
 - **KV-Cache-Stable Ordering:** Deterministic field order across `--json` envelopes (stable prefix; volatile timestamps/cursors at tail).
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
-- **Output Mode Routing (Zero `--format` Flag):** TTY (`isatty && !--json`) renders $\pi_{\text{render}}$ via the 4 `Bun.stringWidth()` archetypes (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; bans `|` table pipes). Headless pipes (`!isatty && !--json`) and *v2* MCP `CallToolResult` emit `compact` $\pi_{\text{sync}}$ wire frames on `query`/`inspect` (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed host-side (`up` RPC / privileged CLI) using `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `view_snapshot_cache` (`CAS` = view-local `view_cas`); other verbs emit ANSI-stripped plain text from the 4 renderers when piped without `--json`. `--json` always emits the canonical envelope (nesting `{ sync: { token, kind, entities?, ops?, boundary? }, ... }` inside `data`).
-- **Sync Fence Mapping:** Host-side `Surface` requires a full `<Scope>/<State>:<CAS>[~<ViewSig>]` token on `--view-fence` (rejects bare delta tokens lacking `<Scope>/` with `E_STALE_FENCE`), matches `(scope_key, current_authz_hash, sync_key)` via `Engine.lookupViewFenceCache`, verifies `CAS === cached.view_cas` (failing closed on miss/eviction/principal mismatch with `E_STALE_FENCE`), decodes `f<Fields>` via `registry.json` view column metadata into `window.fields`, constructs `Engine`'s native `view_fence` (`{ view_id, params, expected_result_sha256, expected_view_cas, window }`), and preserves distinct `Engine` failure codes (`E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, `E_STALE_FENCE`).
+- **Output Mode Routing (Zero `--format` Flag):** TTY (`isatty && !--json`) renders $\pi_{\text{render}}$ via the 4 `Bun.stringWidth()` archetypes (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; bans `|` table pipes). Headless pipes (`!isatty && !--json`) and *v2* MCP `CallToolResult` emit `compact` $\pi_{\text{sync}}$ wire frames on `query`/`inspect` (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed host-side inside `packages/cli` using `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `Surface`'s `.capcli/private/surface_sync.db` cache (`CAS` = Surface-computed short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated whenever `read_epoch` / `active_bundle_sha` changes); other verbs emit ANSI-stripped plain text from the 4 renderers when piped without `--json`. `--json` always emits the canonical envelope (nesting `{ sync: { token, kind, entities?, ops?, boundary? }, ... }` inside `data`).
+- **Sync Fence Mapping:** Host-side `Surface` requires a full `@Scope/State:CAS[~ViewSig]` token on `--view-fence` (rejects bare delta tokens lacking `@Scope/` with `E_STALE_FENCE`), looks up `(scope_key, current_authz_hash, sync_key)` in `surface_sync.db`, verifies `CAS === cached.view_cas` and `cached.bundle_sha === active_bundle_sha` (failing closed on miss/eviction/principal mismatch with `E_STALE_FENCE`), decodes `f<Fields>` via `registry.json` view column metadata into `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)` matching the exact visible slice (`E_STALE_FENCE` otherwise), constructs `Engine`'s native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and preserves distinct `Engine` failure codes (`E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, `E_STALE_FENCE`).
 
 ### 4.2 Exit Codes, Domains & Flags (Closed)
 
@@ -361,15 +364,15 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Enforces `lstat`/`O_NOFOLLOW` non-symlink confinement within `<worktree>` before reading any source; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler/upcast LOC excluding `fixtures`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
-2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Enforces `lstat`/`O_NOFOLLOW` non-symlink/non-hardlink snapshot confinement within `<worktree>` before reading any source; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler/upcast LOC excluding `fixtures`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and optional mock stubs—in-memory only; secrets never persisted).
-4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; forbids projecting `@secret` columns (`E_VERIFY_VIEW`); enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT :limit` + keyset pagination + `-- @key` unique cursor column matching `ORDER BY` (plus optional `-- @cell`, `-- @priority` leading `ORDER BY`, and `-- @fence-cols`) + complete ordered view column schemas (with SQLite metadata columns like `state_epoch`/`last_ts` mapped to `@volatile`) in `registry.json`; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
-5. **Live Snapshot & Drift:** Cold `bun run` subprocess dry-run of `upcastState` / `upcastSignal` against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
+4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against workspace `views/*.sql`; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; walks projection expressions and aliases to forbid deriving any column from `@secret` fields (`E_VERIFY_VIEW`) and propagate `@volatile` from `state_epoch`/`last_ts`; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT :limit` + keyset pagination + `-- @key` unique cursor column matching `ORDER BY` (plus optional `-- @cell`, `-- @priority` leading `ORDER BY` with composite `:cursor_priority, :cursor`, `-- @optional`, and `-- @fence-cols`) + complete ordered view column schemas in `registry.json`; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
+5. **Live Snapshot & Drift:** Cold `BUN_BE_BUN=1` subprocess dry-run of `upcastState` / `upcastSignal` against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
 6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views, unresolved `s.ref()` targets, and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
-7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
+7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit). `verify --surface` executes strictly inside `packages/cli` (`Surface`) after Governance Stages 1–6 to verify `SKILL.md` drift, JSON envelope token cage, and zero banned flags.
 
 **Output:** `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`) + `bundle_sha256`.
 
@@ -395,7 +398,7 @@
 | `loosening` | auto | confirm | confirm |
 | `golden_edit` *(incl. golden retire)* | confirm | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, executes `upcastState`/`upcastSignal` in cold pre-bundled `bun run` subprocesses, reconciles partial SQLite expression indexes (`CREATE INDEX` / drop stale `idx_cell_*`), verifies `VaultRef` presence, rehydrates quarantined `Cell`s (alongside `data repair <cell>`), wipes `view_snapshot_cache`, swaps the active bundle, and promotes the bundle's `contracts.d.ts` to `.capcli/public/sdk/contracts.d.ts`. `apply --reject <pending_id>` marks the staged bundle `rejected`.
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, pauses `up` dispatch via control fence and waits for leased turns to quiesce, executes `upcastState`/`upcastSignal` in batched cold `BUN_BE_BUN=1` subprocesses outside the DB write lock, commits upgraded rows (verifying `state_epoch` CAS), partial SQLite expression indexes (`CREATE INDEX` / drop stale `idx_cell_*`), and `runtime_meta.active_bundle_sha` atomically inside `< 50 ms` `BEGIN IMMEDIATE`, verifies `VaultRef` presence, promotes `contracts.d.ts` to `.capcli/public/sdk/contracts.d.ts`, and resumes `up` dispatch (never silently un-quarantines `quarantined` `Cell`s—`data repair <cell>` owns explicit quarantine recovery). `apply --reject <pending_id>` marks the staged bundle `rejected`.
 
 **Replay:** Under **current policy**, not historical. Result-hash comparison. Live `prod` `Io` ops require `--confirm` under a `human` `Permit`.
 
@@ -406,7 +409,7 @@
 | Constant | Value |
 |---|---|
 | Primitives | **5** (`Cell`, `Signal`, `Effect`, `Permit`, `View`) + `Journal`, frozen. |
 | Effects | **5** (`Mutate`, `Send`, `Cancel`, `Io`, `Fail`), frozen. |
-| Signal fields | **14**, frozen. |
+| Signal fields | **15**, frozen. |
 | Exit codes | **6**, closed (`0, 2, 3, 4, 5, 6`). |
 | Universal flags | **13**, frozen. |
 | Permit depth | **≤ 1** from root (`root → leaf`). |
@@ -433,10 +436,10 @@
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
 - Zero-dep fluent Elysia-style `cell()` + static `s.*` TS SDK (`s.ref`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS + inbound `require_right` gating.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- Zero-dep 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
+- Zero-dep 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
 
@@ -457,7 +460,6 @@
 | `identity_path_mismatch` | Import rejection when source world identity ≠ target *(v2, exit 3)*. |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.actor_meta_json`. |
 | `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
 | `principal` | `Permit` identity class: `human \| agent \| system`. |
 | `read_epoch` | Monotonic `runtime_meta.write_seq` captured when a `View` executes; `stale_snapshot` warns if `< current write_seq`. |
 | `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
 | `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/`. |
 | `taint` | Trust provenance on `Permit` (`clean \| untrusted`). `untrusted` blocks `require_clean` targets until sanitized by a `clean` principal. |
-| `triggered_by_skill` | Optional Surface attribution tag (`[a-z0-9-]`, `≤ 64` chars, `on_invalid: strip_and_warn`); never grants authority. |
 | `turn_budget` | Shared credit pool on `root_id` (`1 unit = 1 Cell turn or 1 Io request`). |
 | `upcastSignal` | Optional pure function exported by a `Cell` to upgrade queued `Signal` payloads across `schema_ver` migrations during `apply`. |
 | `upcastState` | Optional pure function exported by a `Cell` to upgrade persisted `cells.json_state` rows across `schema_ver` migrations during `apply`. |
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -26,7 +26,7 @@
     ├── views/
     │   └── buyer_risk_profile.sql        # Scoped read-only projection (keyset + LIMIT + :scope_key)
     ├── scenarios/
     │   └── escrow_e2e.ts                 # Deterministic E2E scenario (clock advance, fault & webhook injection)
     └── .capcli/                          # Host-owned (created by `capcli init`)
-        ├── private/                      # 0700 capcli:capcli (capcli.db, keys/, snapshots/)
+        ├── private/                      # 0700 capcli:capcli (capcli.db, surface_sync.db, keys/, snapshots/)
         └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/contracts.d.ts, capcli.sock)
 ```
 
@@ -39,14 +39,17 @@
 {
   "capcli_version": "1.0.0",
   "env": "sim",
+  "sim": {
+    "mode": "mock"
+  },
   "vault": {
     "backend": "host_store"
   },
   "limits": {
     "max_workers": 8,
     "timeout_ms": 10000,
     "lease_ttl_ms": 30000,
     "max_attempts": 3,
     "max_prefetch_bytes": 1048576,
     "max_call_egress_bytes": 5242880,
-    "max_indexes_per_cell": 8,
+    "max_indexes": 8,
     "max_webhook_payload_bytes": 1048576,
     "dedup_ttl_ms": 604800000,
-    "max_pending_applies_per_root": 3
+    "max_pending_applies": 3
   },
   "blobs": {
     "max_upload_bytes": 10485760,
@@ -62,6 +65,7 @@
     "target": "ESNext",
     "module": "ESNext",
     "moduleResolution": "bundler",
     "strict": true,
+    "exactOptionalPropertyTypes": true,
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
@@ -122,7 +126,7 @@
   .auth({ type: 'bearer', vaultRef: 'vault://stripe_sk' })
   .rateLimit({ callsPerMin: 300, callsPerMonth: 500_000 })
   .openapiLock({
-    specSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
+    specSha256: '7b91c4e28a10f543d98120ce47ab3f618902dc41e89204ab11f37a89c2e410d3',
     ops: ['create_intent', 'capture', 'refund'],
   })
   .operations({
@@ -148,27 +152,23 @@
   })
   .webhook({
     signatureHeader: 'stripe-signature',
-    scheme: 'hmac_sha256',
+    scheme: 'stripe_v1',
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
-    permitId: 'perm_stripe_webhook',
   })
-  .sim({
-    mode: 'mock',
-    mocks: {
-      create_intent: { id: 'pi_sim_100', client_secret: 'sk_test_sim_secret' },
-      capture: { id: 'pi_sim_100', status: 'succeeded' },
-      refund: { id: 're_sim_100', status: 'succeeded' },
-    },
+  .simMocks({
+    create_intent: { id: 'pi_sim_100', client_secret: 'sk_test_sim_secret' },
+    capture: { id: 'pi_sim_100', status: 'succeeded' },
+    refund: { id: 're_sim_100', status: 'succeeded' },
   })
   .build();
 ```
@@ -189,11 +189,8 @@
       res: s.object({ ok: s.boolean(), ts: s.string().optional() }),
     },
   })
-  .sim({
-    mode: 'mock',
-    mocks: {
-      post_message: { ok: true, ts: '1700000000.000100' },
-    },
+  .simMocks({
+    post_message: { ok: true, ts: '1700000000.000100' },
   })
   .build();
 ```
@@ -207,6 +204,7 @@
 -- views/buyer_risk_profile.sql
 -- @cell buyer_profile
 -- @key account_id
+-- @optional account_id
 -- @fence-cols blocked,manual_review
 SELECT
   partition_key AS account_id,
@@ -217,7 +215,7 @@
 FROM cells
 WHERE cell_type = 'buyer_profile'
   AND deleted_at IS NULL
   AND (:scope_key = '*' OR scope_key = :scope_key)
-  AND (:account_id = '*' OR partition_key = :account_id)
+  AND (:account_id IS NULL OR :account_id = '*' OR partition_key = :account_id)
   AND (:cursor IS NULL OR partition_key > :cursor)
 ORDER BY partition_key ASC
 LIMIT :limit;
@@ -323,7 +321,7 @@
       state: null,
       message: 'reserve',
       payload: { order_id: 'ord_1', amount_cents: 5000 },
-      expectEffects: [{ kind: 'Mutate' }, { kind: 'Send', target: 'escrow_order.ledger_reserved' }],
+      expectEffects: [{ kind: 'Mutate' }, { kind: 'Send', target: 'escrow_order:ord_1.ledger_reserved' }],
     }),
   ])
   .build();
@@ -338,10 +336,10 @@
 export const { manifest, handle, fixtures } = cell('notify')
   .doc('Stateless alert dispatcher routing operational notices to Slack')
   .stateless() // Zero SQLite `cells` row; `ctx.mutate` does not exist on type `ctx`
-  .rights(['io:slack.post_message', 'secret:vault://slack_bot_token'])
+  .rights(['io:slack.post_message'])
   .messages({
     dispatch: {
       schema: s.object({
         account_id: s.ref('buyer_profile'),
         kind: s.string(),
         gate_id: s.string().optional(),
-        expected_epoch: s.int().optional(),
       }),
       requireClean: true,
     },
@@ -355,14 +353,22 @@
       requireClean: true,
     },
   })
   .on('dispatch', ({ payload, ctx }) => {
     const channel = payload.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
     const text = payload.gate_id
-      ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id} epoch=${payload.expected_epoch}`
+      ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
       : `[${payload.kind}] acct=${payload.account_id}`;
 
     return [
       ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack')),
     ];
   })
+  .subscribes('topic.escrow_event', ({ payload, ctx }) => {
+    const p = payload as { account_id: string; kind: string; gate_id?: string };
+    const channel = p.kind === 'steward_approval_needed' ? '#ops-approvals' : '#escrow-events';
+    const text = p.gate_id ? `[${p.kind}] acct=${p.account_id} gate=${p.gate_id}` : `[${p.kind}] acct=${p.account_id}`;
+    return [ctx.io('slack', 'post_message', { channel, text }, ctx.self('slack_ack'))];
+  })
   .on('slack_ack', ({ payload, ctx }) => {
     if (!payload.ok || !payload.data?.ok) return [ctx.fail(payload.error_code ?? 'slack_post_failed')];
     return [];
@@ -409,23 +415,20 @@
       approval_gate: s.nullable(
         s.object({
           gate_id: s.string().index(),
           reason: s.enum(['high_value', 'risk_flag']),
-          requested_epoch: s.int(),
         })
       ),
       pending_timeout_key: s.string().nullable(),
       meta: s.object({
         last_corr_id: s.string().noise(),
-        approved_by_epoch: s.int().optional(),
       }),
     })
   )
   .indexes([['$.status', '$.buyer.account_id']])
   .rights([
     'io:stripe.create_intent',
     'io:stripe.capture',
     'io:stripe.refund',
-    'secret:vault://stripe_sk',
     'send:ledger.reserve',
     'send:ledger.commit',
     'send:ledger.release',
-    'send:notify.dispatch',
+    'send:topic.escrow_event',
   ])
   .messages({
     checkout_submitted: {
@@ -439,8 +442,10 @@
         merchants: s.array(s.object({ merchant_id: s.string(), bps: s.int() })),
         invoice_pdf_blob: s.string().nullable(),
       }),
+      prefetch: {
+        risk: ['buyer_risk_profile', (p) => ({ account_id: p.buyer_account_id })],
+      },
       requireClean: true,
-      onExpiredDedup: 'reject',
       transitions: [['null', 'awaiting_payment']],
     },
     ledger_reserved: {
@@ -457,6 +462,9 @@
         error_code: s.string().optional(),
         http_status: s.int().optional(),
       }),
+      prefetch: {
+        risk: ['buyer_risk_profile', (_p, state) => ({ account_id: state?.buyer.account_id ?? '*' })],
+      },
       requireClean: true,
       transitions: [
         ['reserved', 'awaiting_approval'],
@@ -483,6 +491,7 @@
       transitions: [
         ['reserved', 'captured'],
         ['reserved', 'failed'],
+        ['webhook_received', 'webhook_received'],
       ],
     },
     stripe_webhook_captured: {
@@ -526,112 +535,96 @@
       ],
     },
   })
-  .on(
-    'checkout_submitted',
-    {
-      prefetch: {
-        risk: ['buyer_risk_profile', (p, scope) => ({ scope_key: scope, account_id: p.buyer_account_id })],
-      },
-    },
-    ({ state, payload, views, ctx }) => {
-      if (state !== null) return [ctx.fail('duplicate_checkout_init')];
+  .on('checkout_submitted', ({ state, payload, views, ctx }) => {
+    if (state !== null) return [ctx.fail('duplicate_checkout_init')];
 
-      const risk = views.risk.items[0];
-      if (risk && risk.blocked === 1) return [ctx.fail('buyer_risk_blocked')];
+    const risk = views.risk.items[0];
+    if (risk && risk.blocked === 1) return [ctx.fail('buyer_risk_blocked')];
 
-      const timeoutKey = ctx.uuid();
-      const splits = computePlatformSplits(payload.gross_cents, payload.merchants);
+    const timeoutKey = ctx.uuid();
+    const splits = computePlatformSplits(payload.gross_cents, payload.merchants);
 
-      return [
-        ctx.mutate({
-          status: 'awaiting_payment',
-          buyer: {
-            account_id: payload.buyer_account_id,
-            email: payload.buyer_email,
-            tax_ref: payload.buyer_tax_ref,
-          },
-          escrow: {
-            psp_intent_id: '',
-            currency: 'USD',
-            gross_cents: payload.gross_cents,
-            splits,
-            receipt_blob: payload.invoice_pdf_blob,
-          },
-          approval_gate: null,
-          pending_timeout_key: timeoutKey,
-          meta: { last_corr_id: ctx.corrId },
-        }),
-        ctx.send(
-          'ledger.reserve',
-          { order_id: payload.order_id, amount_cents: payload.gross_cents },
-          {
-            replyTo: ctx.self('ledger_reserved'),
-            cancelKey: timeoutKey,
-            precondition: {
-              viewFence: {
-                view_id: 'buyer_risk_profile',
-                params: { scope_key: ctx.scopeKey, account_id: payload.buyer_account_id },
-                expected_result_sha256: views.risk.result_sha256,
-              },
+    return [
+      ctx.mutate({
+        status: 'awaiting_payment',
+        buyer: {
+          account_id: payload.buyer_account_id,
+          email: payload.buyer_email,
+          tax_ref: payload.buyer_tax_ref,
+        },
+        escrow: {
+          psp_intent_id: '',
+          currency: 'USD',
+          gross_cents: payload.gross_cents,
+          splits,
+          receipt_blob: payload.invoice_pdf_blob,
+        },
+        approval_gate: null,
+        pending_timeout_key: timeoutKey,
+        meta: { last_corr_id: ctx.corrId },
+      }),
+      ctx.send(
+        'ledger.reserve',
+        { order_id: payload.order_id, amount_cents: payload.gross_cents },
+        {
+          replyTo: ctx.self('ledger_reserved'),
+          cancelKey: timeoutKey,
+          precondition: {
+            view_fence: {
+              view_id: 'buyer_risk_profile',
+              params: { account_id: payload.buyer_account_id },
+              expected_result_sha256: views.risk.result_sha256,
             },
-          }
-        ),
-        ctx.send(ctx.self('saga_timeout'), { phase: 'reserve' }, { deliverAt: ctx.ts + 30_000, cancelKey: timeoutKey }),
-      ];
-    }
-  )
+          },
+        }
+      ),
+      ctx.send(ctx.self('saga_timeout'), { phase: 'reserve' }, { deliverAt: ctx.ts + 30_000, cancelKey: timeoutKey }),
+    ];
+  })
   .on('ledger_reserved', ({ state, payload, ctx }) => {
     if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
     if (!payload.ok) {
       return [
         ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
-        ctx.send('notify.dispatch', { account_id: state.buyer.account_id, kind: 'reserve_rejected' }),
+        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'reserve_rejected' }),
       ];
     }
 
     const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
     const nextKey = ctx.uuid();
 
     return [
       ...cancelPrev,
       ctx.mutate({ ...state, status: 'reserved', pending_timeout_key: nextKey }),
       ...awaitReply(ctx, {
         io: ['stripe', 'create_intent', { amount: state.escrow.gross_cents, currency: 'USD' }],
         replyTo: ctx.self('stripe_intent_ready'),
         cancelKey: nextKey,
         timeoutMs: 20_000,
         onTimeout: ctx.self('saga_timeout'),
         timeoutPayload: { phase: 'intent' },
       }),
     ];
   })
-  .on(
-    'stripe_intent_ready',
-    {
-      prefetch: {
-        risk: ['buyer_risk_profile', (_p, scope, state) => ({ scope_key: scope, account_id: state?.buyer.account_id ?? '*' })],
-      },
-    },
-    ({ state, payload, views, ctx }) => {
-      if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
-      const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
+  .on('stripe_intent_ready', ({ state, payload, views, ctx }) => {
+    if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
+    const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
 
-      if (!payload.ok || !payload.data?.id) {
-        return [
-          ...cancelPrev,
-          ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
-          ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-        ];
-      }
+    if (!payload.ok || !payload.data?.id) {
+      return [
+        ...cancelPrev,
+        ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
+        ctx.send('ledger.release', { order_id: ctx.partitionKey }),
+      ];
+    }
 
-      const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
-      const highValue = escrow.gross_cents >= 100_000;
-      const flagged = views.risk.items[0]?.manual_review === 1;
+    const escrow = { ...state.escrow, psp_intent_id: payload.data.id };
+    const highValue = escrow.gross_cents >= 100_000;
+    const flagged = views.risk.items[0]?.manual_review === 1;
 
-      if (highValue || flagged) {
-        const gateId = ctx.uuid();
-        return [
-          ...cancelPrev,
-          ctx.mutate({
-            ...state,
-            status: 'awaiting_approval',
-            escrow,
-            approval_gate: {
-              gate_id: gateId,
-              reason: highValue ? 'high_value' : 'risk_flag',
-              requested_epoch: ctx.epoch + 1,
-            },
-            pending_timeout_key: gateId,
-          }),
-          ctx.send('notify.dispatch', {
-            account_id: state.buyer.account_id,
-            kind: 'steward_approval_needed',
-            gate_id: gateId,
-            expected_epoch: ctx.epoch + 1,
-          }),
-          ctx.send(ctx.self('saga_timeout'), { phase: 'approval' }, { deliverAt: ctx.ts + 86_400_000, cancelKey: gateId }),
-        ];
-      }
+    if (highValue || flagged) {
+      const gateId = ctx.uuid();
+      return [
+        ...cancelPrev,
+        ctx.mutate({
+          ...state,
+          status: 'awaiting_approval',
+          escrow,
+          approval_gate: {
+            gate_id: gateId,
+            reason: highValue ? 'high_value' : 'risk_flag',
+          },
+          pending_timeout_key: gateId,
+        }),
+        ctx.send('topic.escrow_event', {
+          account_id: state.buyer.account_id,
+          kind: 'steward_approval_needed',
+          gate_id: gateId,
+        }),
+        ctx.send(ctx.self('saga_timeout'), { phase: 'approval' }, { deliverAt: ctx.ts + 86_400_000, cancelKey: gateId }),
+      ];
+    }
 
-      const captureKey = ctx.uuid();
-      return [
-        ...cancelPrev,
-        ctx.mutate({ ...state, escrow, pending_timeout_key: captureKey }),
-        ...awaitReply(ctx, {
-          io: ['stripe', 'capture', { id: payload.data.id, amount_to_capture: escrow.gross_cents }],
-          replyTo: ctx.self('stripe_captured'),
-          cancelKey: captureKey,
-          timeoutMs: 20_000,
-          onTimeout: ctx.self('saga_timeout'),
-          timeoutPayload: { phase: 'capture' },
-        }),
-      ];
-    }
-  )
+    const captureKey = ctx.uuid();
+    return [
+      ...cancelPrev,
+      ctx.mutate({ ...state, escrow, pending_timeout_key: captureKey }),
+      ...awaitReply(ctx, {
+        io: ['stripe', 'capture', { id: payload.data.id, amount_to_capture: escrow.gross_cents }],
+        replyTo: ctx.self('stripe_captured'),
+        cancelKey: captureKey,
+        timeoutMs: 20_000,
+        onTimeout: ctx.self('saga_timeout'),
+        timeoutPayload: { phase: 'capture' },
+      }),
+    ];
+  })
   .on('steward_approved', ({ state, payload, ctx }) => {
     if (!state?.escrow || state.status !== 'awaiting_approval' || !state.approval_gate) {
       return [ctx.fail('invalid_approval_state')];
     }
     if (payload.gate_id !== state.approval_gate.gate_id) {
       return [ctx.fail('gate_id_mismatch')];
     }
 
     const cancelGate = [ctx.cancel(state.approval_gate.gate_id)];
 
     if (payload.decision === 'reject') {
       return [
         ...cancelGate,
         ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
         ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-        ctx.send('notify.dispatch', { account_id: state.buyer.account_id, kind: 'approval_rejected' }),
+        ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'approval_rejected' }),
       ];
     }
 
     const captureKey = ctx.uuid();
     return [
       ...cancelGate,
       ctx.mutate({
         ...state,
         status: 'reserved',
         approval_gate: null,
         pending_timeout_key: captureKey,
-        meta: { ...state.meta, approved_by_epoch: ctx.epoch },
+        meta: state.meta,
       }),
       ...awaitReply(ctx, {
         io: ['stripe', 'capture', { id: state.escrow.psp_intent_id, amount_to_capture: state.escrow.gross_cents }],
         replyTo: ctx.self('stripe_captured'),
         cancelKey: captureKey,
         timeoutMs: 20_000,
         onTimeout: ctx.self('saga_timeout'),
         timeoutPayload: { phase: 'capture' },
       }),
     ];
   })
   .on('stripe_captured', ({ state, payload, ctx }) => {
     if (!state?.escrow) return [ctx.fail('missing_escrow_state')];
+    if (state.status === 'webhook_received') return [];
     const cancelPrev = state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : [];
 
     if (!payload.ok || payload.data?.status !== 'succeeded') {
       return [
         ...cancelPrev,
         ctx.mutate({ ...state, status: 'failed', pending_timeout_key: null }),
         ctx.send('ledger.release', { order_id: ctx.partitionKey }),
       ];
     }
 
     return [
       ...cancelPrev,
       ctx.mutate({
         ...state,
         status: 'captured',
         pending_timeout_key: null,
         escrow: {
           ...state.escrow,
           splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })),
         },
       }),
       ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
-      ctx.send('notify.dispatch', { account_id: state.buyer.account_id, kind: 'order_captured' }),
+      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
     ];
   })
   .on('stripe_webhook_captured', ({ state, payload, ctx }) => {
     if (!state?.escrow) return [ctx.fail('orphan_webhook')];
     if (state.status !== 'reserved') return [ctx.fail('invalid_webhook_state')];
     const webhookMs = payload.webhook_ts * 1000;
     if (
       ctx.taint === 'untrusted' &&
       !isValidWebhookReplayWindow(webhookMs, ctx.ts, state.escrow.psp_intent_id, payload.psp_intent_id)
     ) {
       return [ctx.fail('untrusted_webhook_mismatch')];
     }
     if (payload.captured_cents !== state.escrow.gross_cents) {
       return [ctx.fail('webhook_amount_mismatch')];
     }
-    if (state.status === 'captured' || state.status === 'webhook_received') return [];
 
     return [
       ...(state.pending_timeout_key ? [ctx.cancel(state.pending_timeout_key)] : []),
       ctx.mutate({
         ...state,
         status: 'webhook_received',
         approval_gate: null,
         pending_timeout_key: null,
       }),
     ];
   })
   .on('reconcile_webhook', ({ state, payload, ctx }) => {
     if (!state?.escrow || state.status !== 'webhook_received') return [ctx.fail('invalid_reconcile_state')];
     if (payload.psp_intent_id !== state.escrow.psp_intent_id) return [ctx.fail('intent_mismatch')];
     if (payload.decision === 'release') {
       return [
         ctx.mutate({ ...state, status: 'failed' }),
         ctx.send('ledger.release', { order_id: ctx.partitionKey }),
       ];
     }
     return [
       ctx.mutate({
         ...state,
         status: 'captured',
         escrow: {
           ...state.escrow,
           splits: state.escrow.splits.map((sp) => ({ ...sp, settled_at: ctx.ts })),
         },
       }),
       ctx.send('ledger.commit', { order_id: ctx.partitionKey, settled_cents: state.escrow.gross_cents }),
-      ctx.send('notify.dispatch', { account_id: state.buyer.account_id, kind: 'order_captured' }),
+      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: 'order_captured' }),
     ];
   })
   .on('stripe_refunded', ({ payload, ctx }) => {
     if (!payload.ok) return [ctx.fail(payload.error_code ?? 'stripe_refund_failed')];
     return [];
   })
   .on('saga_timeout', ({ state, payload, ctx }) => {
     if (!state || state.status === 'captured' || state.status === 'failed') return [];
     return [
       ctx.mutate({ ...state, status: 'failed', approval_gate: null, pending_timeout_key: null }),
       ctx.send('ledger.release', { order_id: ctx.partitionKey }),
-      ctx.send('notify.dispatch', { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
+      ctx.send('topic.escrow_event', { account_id: state.buyer.account_id, kind: `timeout_${payload.phase}` }),
     ];
   })
   .subscribes('topic.fraud_flagged', ({ state, ctx }) => {
     if (!state?.escrow || state.status === 'failed') return [];
     return [
-      ctx.cancelCorr(ctx.corrId),
+      ctx.cancelSelfCorr(state.meta.last_corr_id),
       ctx.mutate({ ...state, status: 'disputed', approval_gate: null, pending_timeout_key: null }),
       ...(state.escrow.psp_intent_id
         ? [ctx.io('stripe', 'refund', { payment_intent: state.escrow.psp_intent_id }, ctx.self('stripe_refunded'))]
         : []),
       ctx.send('ledger.release', { order_id: ctx.partitionKey }),
     ];
   })
@@ -686,7 +679,7 @@
       expectEffects: [
         { kind: 'Cancel' },
         { kind: 'Mutate' },
-        { kind: 'Send', target: 'notify.dispatch' },
+        { kind: 'Send', target: 'topic.escrow_event' },
         { kind: 'Send' },
       ],
     }),
@@ -743,8 +736,29 @@
     t.assertCell('escrow_order', 'ord_high', (s) => s?.status === 'failed');
     t.assertCell('ledger', 'ord_high', (s) => s?.status === 'released' && s.amount_cents === 0);
 
-    // 4. Tenant isolation check: tenant_other cannot read tenant_acme orders
-    const foreignRows = t.query('buyer_risk_profile', { scope_key: 'tenant_other', account_id: '*' });
-    t.assert(foreignRows.items.length === 0, 'cross-tenant view leak');
+    // 4. Webhook untrusted -> clean reconciliation exercises reconcile_webhook path
+    t.mockIo('stripe', 'create_intent', { id: 'pi_wh_1', client_secret: 'sk_test_wh' });
+    t.emit('escrow_order:ord_wh.checkout_submitted', {
+      order_id: 'ord_wh',
+      buyer_account_id: 'acct_1',
+      buyer_email: 'buyer@acme.test',
+      buyer_tax_ref: 'TAX-99',
+      gross_cents: 12_000,
+      merchants: [{ merchant_id: 'm_1', bps: 10_000 }],
+      invoice_pdf_blob: null,
+    });
+    t.drain({ holdIo: [['stripe', 'capture']] });
+    t.injectWebhook('stripe', {
+      id: 'pi_wh_1',
+      amount_received: 12_000,
+      created: Math.floor(t.nowMs() / 1000),
+      metadata: { scope_key: 'tenant_acme', order_id: 'ord_wh' },
+    });
+    t.drain();
+    t.assertCell('escrow_order', 'ord_wh', (s) => s?.status === 'webhook_received');
+    t.emit('escrow_order:ord_wh.reconcile_webhook', { psp_intent_id: 'pi_wh_1', decision: 'commit' });
+    t.drain();
+    t.assertCell('escrow_order', 'ord_wh', (s) => s?.status === 'captured');
+
+    // 5. Tenant isolation check: tenant_other bound by harness scope cannot see tenant_acme profiles
+    t.asScope('tenant_other', (other) => {
+      const foreignRows = other.query('buyer_risk_profile', { account_id: '*' });
+      t.assert(foreignRows.items.length === 0, 'cross-tenant view leak');
+    });
   });
 ```
 
@@ -769,11 +783,10 @@
       "outbound_edges": [
         "io:stripe.create_intent",
         "io:stripe.capture",
         "io:stripe.refund",
-        "secret:vault://stripe_sk",
         "send:ledger.reserve",
         "send:ledger.commit",
         "send:ledger.release",
-        "send:notify.dispatch"
+        "send:topic.escrow_event"
       ],
       "transitions": {
         "checkout_submitted": [["null", "awaiting_payment"]],
@@ -782,7 +795,7 @@
         "steward_approved": [["awaiting_approval", "reserved"], ["awaiting_approval", "failed"]],
-        "stripe_captured": [["reserved", "captured"], ["reserved", "failed"]],
+        "stripe_captured": [["reserved", "captured"], ["reserved", "failed"], ["webhook_received", "webhook_received"]],
         "stripe_webhook_captured": [["reserved", "webhook_received"]],
         "reconcile_webhook": [["webhook_received", "captured"], ["webhook_received", "failed"]],
         "stripe_refunded": [],
@@ -807,7 +820,7 @@
   export interface Views {
     buyer_risk_profile: {
-      params: { scope_key: string; account_id: string; cursor?: string | null; limit?: number };
+      params: { account_id?: string; cursor?: string | null; limit?: number };
       row: { account_id: string; blocked: number; manual_review: number; tier: string; row_epoch: number };
     };
   }
@@ -819,29 +832,33 @@
 
 ```bash
 # 1. Initialize lazy workspace, SQLite DB, keys, root Permit, SKILL.md, tsconfig.json
-capcli init
-# -> writes system.manifest, tsconfig.json, SKILL.md, .capcli/{private,public}
+capcli init --env sim
+# -> writes system.manifest (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
+
+# 1b. Import OpenAPI lock & bootstrap stripe resource config before authoring dependent Cells
+capcli init resource stripe --openapi https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json --ops create_intent,capture,refund --sync
 
 # 2. Out-of-band Vault secret provisioning (never touches journal)
 printf 'sk_live_xxx' | capcli permit secret set vault://stripe_sk
 printf 'whsec_xxx'   | capcli permit secret set vault://stripe_whsec
 printf 'xoxb_xxx'    | capcli permit secret set vault://slack_bot_token
 
-# 3. Grant attenuated Permit to autonomous agent scoped strictly to tenant_acme
-#    Includes downstream saga rights; deliberately omits `approve:escrow.high_value` and `io:stripe.refund`
+# 3. Grant attenuated entry Permit to autonomous agent scoped strictly to tenant_acme
+#    Grants edge entry rights only; downstream Cell effects use verified manifest.required_rights
+#    Deliberately omits `approve:escrow.high_value`
 capcli permit grant \
   --principal agent \
   --scope-key tenant_acme \
   --budget 500 \
-  --rights "send:escrow_order.*,send:buyer_profile.*,send:ledger.reserve,send:ledger.commit,send:ledger.release,send:notify.dispatch,io:stripe.create_intent,io:stripe.capture,io:slack.post_message,secret:vault://stripe_sk,secret:vault://slack_bot_token,view:overview,view:subsequences,view:buyer_risk_profile" \
+  --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile" \
   --json
 
-# 3b. Grant narrow untrusted system Permit for Stripe webhook ingress across tenants
+# 3b. Grant & bind narrow untrusted system Permit to Stripe webhook ingress dynamically in capcli.db
 capcli permit grant \
-  --id perm_stripe_webhook \
   --principal system \
   --taint untrusted \
   --scope-key '*' \
+  --webhook stripe \
   --rights "send:escrow_order.stripe_webhook_captured" \
   --json
 ```
@@ -895,12 +912,11 @@
 ```bash
-# 6. Explore Io probe in sim mode before writing Cells
-capcli init resource stripe --openapi https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json --ops create_intent,capture,refund --sync
+# 6. Explore Io probe in sim mode before writing Cells
 capcli emit io.stripe.create_intent '{"amount":150000,"currency":"USD"}' \
   --permit "$AGENT_TOKEN" --scope-key tenant_acme --corr corr_probe_1 --intent "probe stripe intent"
 
 # 7. Inspect recurring corr_id patterns and crystallize into Cell / Scenario
 capcli query subsequences --scope-key tenant_acme
```
 
 *(Also apply the remaining walk-through fixes below in `docs/capcli.demo.md`:)*

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -983,16 +983,18 @@
 ```text
-corr_ord_900  (scope=tenant_acme, turns=5, budget=6)
+corr_ord_900  (scope=tenant_acme, turns=6, budget=8)
   ├─ [1] escrow_order:ord_900.checkout_submitted       committed   epoch=1   18ms
   │   ├─ [2] ledger:ord_900.reserve                    committed   epoch=1   14ms
   │   │   └─ [3] escrow_order:ord_900.ledger_reserved  committed   epoch=2   16ms
   │   │       └─ [io] stripe.create_intent             done        pi_sim_100  22ms
   │   │           └─ [4] escrow_order:ord_900.stripe_intent_ready  committed  epoch=3  15ms
-  │   │               ├─ [5] notify.dispatch           committed   slack.post_message  19ms
+  │   │               ├─ [5] topic.escrow_event → notify           committed   8ms
+  │   │               │   └─ [io] slack.post_message             done        ts=1700000000.1  14ms
+  │   │               │       └─ [6] notify.slack_ack          committed   5ms
   │   │               └─ [queued] escrow_order:ord_900.saga_timeout  deliver_at=+24h
   └─ status=awaiting_approval  gate_id=a4f9...  expected_epoch=3
 ```
 
@@ -1013,7 +1015,7 @@
 # 16. Stale retry on epoch=3 after approval bumped epoch to 5 -> rejected safely at Admission Gate
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"a4f9","decision":"approve"}' \
   --expected-epoch 3 --scope-key tenant_acme --json
 # -> exit_code: 2, diagnostic.code: "E_STALE_FENCE"
 
 # 17. Query scoped SQL view: JSON envelope vs headless compact delta & ViewSig fence
 capcli query buyer_risk_profile '{"account_id":"*","limit":10}' --scope-key tenant_acme --json
 
-# 17b. Headless pipe emits compact π_sync frame with budget & field projection (2 rows exist: acct_1, acct_2; CAS = view-local view_cas)
+# 17b. Headless pipe emits compact π_sync frame with budget & field projection (2 rows exist: acct_1, acct_2; CAS = Surface view_cas)
 capcli query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_acme --fields blocked,tier --budget 60 | cat
-# -> @k7m2p9x1/m3b8x2v9:v14~f4a8,cacct_1
+# -> @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1
 # -> + acct_1 blocked=0 tier="vip"
 # -> ... 1/2 >acct_1
 
 # 17c. Cross-cell hidden-target --view-fence (requires full token; resolves buyer_account_id via s.ref('buyer_profile') -> acct_9 > cacct_1) rejected at Admission Gate (0 budget spent, exit 2)
 capcli emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9",...}' \
   --permit "$AGENT_TOKEN" --scope-key tenant_acme --intent "submit unseen account" \
-  --view-fence k7m2p9x1/m3b8x2v9:v14~f4a8,cacct_1 --json
+  --view-fence @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --json
 # -> exit_code: 2, diagnostic.code: "E_FIELD_MASKED" (manual_review missing from @fence-cols f4a8; if present, acct_9 > cacct_1 triggers E_HIDDEN_TARGET)
 
-# 17d. Poll unchanged view after @volatile write on buyer_profile bumps view_cas v14 -> v15 (2 tokens; unrelated escrow_order writes emit `=`)
+# 17d. Poll unchanged view after @volatile write on buyer_profile changes Surface view_cas c8d4e1 -> 9a3f02 (2 tokens; unrelated escrow_order writes emit `=`)
 capcli query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_acme \
-  --since k7m2p9x1/m3b8x2v9:v14~f4a8,cacct_1 --fields blocked,tier --budget 60 | cat
-# -> =:v15
+  --since @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --fields blocked,tier --budget 60 | cat
+# -> =:9a3f02
 ```
