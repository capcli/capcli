```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -3,7 +3,7 @@
 > **Status:** Day-1 Canonical Baseline  
-> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `SQLite` + `Pure Subprocess SDK`)  
-> **Identity:** Userspace durable actor runtime. Single node. Zero OS-kernel or real-time ambitions.
+> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `Bun`/`bun:sqlite` + `Pure TypeScript Subprocess SDK`)  
+> **Identity:** Userspace durable actor runtime on Bun. Single node. Zero OS-kernel, polyglot, or real-time ambitions.
 
 ---
 
@@ -29,19 +29,22 @@
 ```text
 Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, local client cursors)
     ↓ calls
 Governance (verify, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, and zero build-tooling state.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, and zero build-tooling state. The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile`; `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports.
 
 ### Threat Model (Two Isolation Zones)
 
 **Adversary:** Buggy or malicious handler code; autonomous agent with workspace write access; prompt-injected untrusted data.
 
 1. **Worker Execution Boundary (per turn):**
-   - Engine spawns a cold subprocess (`stdin` JSON → `stdout` JSON, `stderr` logs) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks.
+   - Engine spawns a cold pre-bundled Bun `.js` subprocess (`bun run`, `stdin` JSON → `stdout` JSON, `stderr` logs) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks. AST bans act as static hygiene; hard isolation derives from outer OS confinement, zero ambient secrets, and Engine validation of `Effect[]`.
    - Host OS confinement (FS, network, cgroups) is strictly delegated to the outer OS/container boundary (`status` reports `isolation: host-confined | cooperative`).
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
@@ -64,12 +67,13 @@
 handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint})
   → Effect[]
 ```
 
-- **Subprocess ABI:** Handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`.
-- **Purity:** SDK bans global clock + RNG (`Date.now`, `Math.random`, Python `random`, `uuid4`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
-- **AST Bans at Verify:** Dynamic imports, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
+- **Subprocess ABI & Pre-Bundled Execution:** Handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`. Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime JIT schema compilers (`new Function`/`eval`) inside cold workers.
+- **Type-Safe Fluent Chain SDK:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), `ctx.send`/`ctx.io` target literals, and `s.*` closed schemas (`additionalProperties: false` + `@pii`/`@secret` tags) from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Cross-Cell "Eden" Contracts:** `verify` and `init resource` generate `.capcli/public/sdk/contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.json` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports.
+- **Purity:** SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
+- **AST Bans at Verify:** Dynamic imports, dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
-  - Single-file: `cells/<id>.ts|.py` exporting `manifest`, `handle()`, and optional `fixtures` (`golden: true` markers).
+  - Single-file: `cells/<id>.ts` exporting `manifest`, `handle()`, and optional `fixtures` (`golden: true` markers) via `cell(...).build()` or direct exports.
   - Flat directory: `cells/<id>/` (`cell.manifest`, `src/`, `fixtures/`). Nested sub-cells forbidden.
   - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
 - **One Storage Model (`JSON` + Expression Indexes):**
@@ -143,11 +147,11 @@
 ### 1.5 `View` (Unified Scoped Read-Only Projection) & Static Registry
 
-- **One Read Engine:** Parameterized `views/*.sql` files validated at `verify` via `sqlite3_set_authorizer` (blocks writes, `ATTACH`, DDL, `load_extension`, multi-statement SQL).
+- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, multi-statement SQL).
 - **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]`.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, read_epoch, stale_snapshot? }`.
-- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/registry.json` (schemas, DAG edges, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers code + manifests + `resources/` + `views/` (`view_sha256` per view) + OpenAPI locks. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/registry.json` (schemas, DAG edges, `<60`-token summaries; live health queried at read time via `View`s) alongside pre-bundled `.js` Cell artifacts and updates `.capcli/public/sdk/contracts.d.ts`. `bundle_sha256` covers code + manifests + `resources/` + `views/` (`view_sha256` per view) + OpenAPI locks. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -155,7 +159,7 @@
 
 ### 2.1 One File: `capcli.db`
 
-All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling).
+All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections).
 
 | Table | Purpose & Closed Statuses |
 |---|---|
@@ -200,10 +204,10 @@
 
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
-3. Spawn pure subprocess (`stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
+3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
 4. Validate output schemas & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
-**Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold process per turn. Zero warm pools.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
+**Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
 
 ### 2.6 Failure, Settlement & Fault Attribution
 
@@ -247,26 +251,38 @@
 
 ## 3. Canonical Repository Layout & Workspaces
 
+### `capcli` Runtime Workspace (Non-Monolithic Package Split)
+
+```text
+capcli/
+└── packages/
+    ├── sdk/                         # Pure TS fluent cell() chain, s.* DSL, awaitReply(), stdin→stdout harness (zero I/O)
+    ├── engine/                      # bun:sqlite store, dispatcher, Io HTTP driver, cold Bun runner, scrubbers
+    ├── governance/                  # verify (AST/SQL/determinism/Bun.build), apply matrix, snapshots, thrash breaker
+    └── cli/                         # 10 verbs, JSON envelopes, 4 renderers, SKILL.md, Unix socket RPC (→ single binary)
+```
+
+### User Project Workspace (`workspace/` — Lazy Materialization)
+
+`init` writes `system.manifest`, `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
+
 ```text
 workspace/
 ├── system.manifest                  # capcli_version pin, env pin, Vault backend (env | vault_cmd | host store), scale caps
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify --surface` checks drift)
-├── lib/                             # Pure stateless helpers (AST purity + LOC ceiling enforced)
-├── cells/
-│   ├── <cell_id>.ts|.py             # Single-file Cell (manifest + handle)
-│   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
-│       ├── cell.manifest            # concurrency, lifecycle, retired?, indexes[], prefetch[],
-│       │                            #   messages, subscribes[], required_rights[], turn_budget_ceiling
-│       ├── src/                     # Pure handlers + schemas (@pii/@secret tags)
-│       └── fixtures/                # Unit + regression traces (golden: true markers)
-├── resources/<resource_id>/         # Declarative HTTP(S) Io specs + sim mocks
+├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
+├── cells/                           # [lazy]
+│   ├── <cell_id>.ts                 # Single-file TypeScript Cell (fluent cell() chain or manifest + handle)
+│   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
+│       ├── cell.manifest            # concurrency, lifecycle, retired?, indexes[], prefetch[],
+│       │                            #   messages, subscribes[], required_rights[], turn_budget_ceiling
+│       ├── src/                     # Pure handlers + schemas (@pii/@secret tags)
+│       └── fixtures/                # Unit + regression traces (golden: true markers)
+├── resources/<resource_id>/         # [lazy] Declarative HTTP(S) Io specs + sim mocks
 │   ├── resource.json                # egress_hosts, vault_refs, auth, operations, rate_limit, webhook, sim
 │   ├── openapi.lock.json            # Optional trimmed OpenAPI 3.0/3.1 lock (--ops subset)
 │   └── cassettes/*.jsonl            # Sim mock recordings
-├── views/
+├── views/                           # [lazy overrides; defaults served from embedded engine views]
 │   ├── overview.sql                 # Default: active cells/io/dlq, stale targets (:scope_key bound)
 │   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
 │   ├── diagnostic_trace.sql         # Default forensic causal walk
 │   ├── primitive_failures.sql       # Default DLQ/error grouping
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
-├── scenarios/*.e2e.json             # E2E tests (advance_clock_ms, mock_io, faults)
+├── scenarios/*.e2e.json             # [lazy] E2E tests (advance_clock_ms, mock_io, faults)
 └── .capcli/                         # HOST-OWNED
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, keys/, snapshots/
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/, sdk/
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts)
 ```
 
 **`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + `lib/` RW and materializes peer `Cell`s as RO contract stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
@@ -323,7 +339,7 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `--lang <ts\|py> [--seed]` initializes `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, `lib/`, default `views/`, `sdk/` (`--seed` creates starter example `Cell` + `View` + scenario). Also `init worktree --scope <cell>`, `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync]`. |
+| **`init`** | `[--seed]` initializes `system.manifest`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init worktree --scope <cell>`, `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync]`. |
 | **`status`** | ≤ 200-token `whoami` + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]`), `--caps`, `--scope <cell>`, `--drift` (workspace/DB drift summary), `--receipt` (aligned receipt of last turn), `--watch` (TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). |
@@ -349,17 +365,17 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Compile, Purity & Anti-Spaghetti:** AST bans (dynamic imports, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`.
-2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold subprocesses.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** TypeScript check against `.capcli/public/sdk/contracts.d.ts`, AST bans (dynamic imports, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.json` against `openapi.lock.json`, SSRF host rules, and sim `cassettes/*.jsonl` (in-memory only; secrets never persisted).
-4. **View SQL Proof (`sqlite3_set_authorizer` + `EXPLAIN`):** Denies `OpenWrite`, `ATTACH`, `DROP`, `ALTER`, `load_extension`, `writefile`, `readfile`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on test fixtures.
+4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
 6. **Scenarios & Reachability:** Executes `scenarios/*.e2e.json` with fault/mock injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
 
-**Output:** `registry.json` (`bundle_sha256`-addressed) + `bundle_sha256`.
+**Output:** `registry.json` (`bundle_sha256`-addressed) + pre-bundled `.js` Cell artifacts + `.capcli/public/sdk/contracts.d.ts` + `bundle_sha256`.
 
 ### 5.2 OpenAPI JSON Sync (`init resource`)
 
 - **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--sync]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
 - **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only, pins `resources/<id>/openapi.lock.json` + `spec_sha256`.
-- **SSRF-validates source URL and `servers[].url`**, generates `resource.json` + typed `lib/` request/response helpers + sim mock cassettes.
+- **SSRF-validates source URL and `servers[].url`**, generates `resource.json` + typed `lib/` request/response helpers + `.capcli/public/sdk/contracts.d.ts` bindings + sim mock cassettes.
 
 ### 5.3 Apply (Atomic Cutover)
@@ -403,11 +419,11 @@
 ### Day-1 (`v1` Cohesive Core)
-- Single-writer SQLite Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`).
-- Cold `stdin → stdout` JSON subprocess worker (`stderr` logs, outer host confinement, AST purity + double-run determinism, SDK JCS + clock/RNG bans, `HMAC` `ctx.uuid`).
-- Single JSON `Cell` storage + manifest expression indexes; SDK `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
+- Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
+- TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
+- Fluent Elysia-style `cell()` TS SDK + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + declarative `resources/*.json` + OpenAPI lock import + sim cassettes + webhook ingress (`taint: untrusted`).
-- Unified `View` engine (`sqlite3_set_authorizer` read-only proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI (`--json` envelope, 4 human renderers, local `attention_cursors`, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default `views/`, `data trace --to-cell|--to-scenario`).
+- Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
+- 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 human renderers, local `attention_cursors`, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
```



No—missed 8 structural gaps: `tsconfig.json` resolution in `workspace/`, `cells/<id>/` directory `cell.manifest` drift vs `cell()` builder, `init resource` blowing the `lib/` LOC ceiling, `async`/bare-import/`process`/`crypto` purity leaks, multi-worktree `contracts.d.ts` races, SQLite DoS/RNG function blacklists, `SKILL.md` references to non-materialized `views/*.sql`, and §8 definitions.

Complete patch against canonical v1.0:

```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -3,7 +3,7 @@
 > **Status:** Day-1 Canonical Baseline  
-> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `SQLite` + `Pure Subprocess SDK`)  
-> **Identity:** Userspace durable actor runtime. Single node. Zero OS-kernel or real-time ambitions.
+> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `Bun`/`bun:sqlite` + `Pure TypeScript Subprocess SDK`)  
+> **Identity:** Userspace durable actor runtime on Bun. Single node. Zero OS-kernel, polyglot, or real-time ambitions.
 
 ---
 
@@ -17,7 +17,7 @@
 ### Operating Loop (`Explore → Crystallize → Sleep`)
 
 1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and `emit io.<resource>.<op>` in `sim` mode (configured from OpenAPI lock imports) tagged with `--corr`. Every probe records atomically to `journal`.
-2. **Crystallize:** Stabilized `corr_id` patterns surfaced by `views/subsequences.sql` are extracted (`data trace <corr> --to-cell`), compiled into deterministic `Cell`s + `fixtures/`, verified offline, and pinned with `golden: true`.
+2. **Crystallize:** Stabilized `corr_id` patterns surfaced by `query subsequences` are extracted (`data trace <corr> --to-cell`), compiled into deterministic TypeScript `cell()` `Cell`s + `fixtures/`, verified offline, and pinned with `golden: true`.
 3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.
 
 ### Layer Dependency (Strict, Never Fused)
@@ -29,19 +29,22 @@
 ```text
 Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, local client cursors)
     ↓ calls
 Governance (verify, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, and zero build-tooling state.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, and zero build-tooling state. The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile`; `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports.
 
 ### Threat Model (Two Isolation Zones)
 
 **Adversary:** Buggy or malicious handler code; autonomous agent with workspace write access; prompt-injected untrusted data.
 
 1. **Worker Execution Boundary (per turn):**
-   - Engine spawns a cold subprocess (`stdin` JSON → `stdout` JSON, `stderr` logs) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks.
+   - Engine spawns a cold pre-bundled Bun `.js` subprocess (`bun run`, `stdin` JSON → `stdout` JSON, `stderr` logs) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks. AST bans act as static hygiene; hard isolation derives from outer OS confinement, zero ambient secrets, and Engine validation of `Effect[]`.
    - Host OS confinement (FS, network, cgroups) is strictly delegated to the outer OS/container boundary (`status` reports `isolation: host-confined | cooperative`).
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
@@ -64,13 +67,14 @@
 handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint})
   → Effect[]
 ```
 
-- **Subprocess ABI:** Handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`.
-- **Purity:** SDK bans global clock + RNG (`Date.now`, `Math.random`, Python `random`, `uuid4`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
-- **AST Bans at Verify:** Dynamic imports, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
+- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`. Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime JIT schema compilers (`new Function`/`eval`) inside cold workers.
+- **Type-Safe Fluent Chain SDK:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), `ctx.send`/`ctx.io` target literals, and `s.*` closed schemas (`additionalProperties: false` + `@pii`/`@secret` tags) from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.json`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
+- **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
+- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
-  - Single-file: `cells/<id>.ts|.py` exporting `manifest`, `handle()`, and optional `fixtures` (`golden: true` markers).
-  - Flat directory: `cells/<id>/` (`cell.manifest`, `src/`, `fixtures/`). Nested sub-cells forbidden.
+  - Single-file: `cells/<id>.ts` exporting `{ manifest, handle, fixtures }` via `cell(...).build()` (or direct exports).
+  - Flat directory: `cells/<id>/` (`index.ts` calling `cell(...).build()`, split pure files in `src/`, and `fixtures/`). Nested sub-cells and separate hand-maintained `cell.manifest` JSON files forbidden.
   - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
 - **One Storage Model (`JSON` + Expression Indexes):**
   - Stateful `CellInstance`s (`partitioned(partition_by)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
@@ -78,7 +82,7 @@
   - Fast relational lookups use manifest-declared **SQLite expression indexes** (`json_extract(json_state, '$.status')`) queried via `View`s.
   - `@pii` and `@secret` schema annotations drive redaction and synthesis uniformly.
 - **Manifest & Lifecycle:**
-  - `cell.manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
+  - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
   - Optional pure exports `upcastState(old_ver, state) → new_state` and `upcastSignal(old_ver, payload) → new_payload` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` atomically during `apply`.
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
   - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler LOC, `≤ 12` declared outbound `required_rights`.
@@ -143,11 +147,11 @@
 ### 1.5 `View` (Unified Scoped Read-Only Projection) & Static Registry
 
-- **One Read Engine:** Parameterized `views/*.sql` files validated at `verify` via `sqlite3_set_authorizer` (blocks writes, `ATTACH`, DDL, `load_extension`, multi-statement SQL).
+- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL).
 - **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]`.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, read_epoch, stale_snapshot? }`.
-- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/registry.json` (schemas, DAG edges, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers code + manifests + `resources/` + `views/` (`view_sha256` per view) + OpenAPI locks. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/` + `views/` (`view_sha256` per view) + `system.manifest` + OpenAPI locks. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -155,7 +159,7 @@
 
 ### 2.1 One File: `capcli.db`
 
-All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling).
+All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections).
 
 | Table | Purpose & Closed Statuses |
 |---|---|
@@ -200,10 +204,10 @@
 
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
-3. Spawn pure subprocess (`stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
+3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
 4. Validate output schemas & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
-**Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold process per turn. Zero warm pools.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
+**Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
 
 ### 2.6 Failure, Settlement & Fault Attribution
 
@@ -247,28 +251,41 @@
 
 ## 3. Canonical Repository Layout & Workspaces
 
+### `capcli` Runtime Workspace (Non-Monolithic Package Split)
+
+```text
+capcli/
+└── packages/
+    ├── sdk/                         # Pure TS fluent cell() chain, s.* DSL, awaitReply(), stdin→stdout harness (zero I/O)
+    ├── engine/                      # bun:sqlite store, dispatcher, Io HTTP driver, cold Bun runner, scrubbers
+    ├── governance/                  # verify (AST/SQL/determinism/Bun.build), apply matrix, snapshots, thrash breaker
+    └── cli/                         # 10 verbs, JSON envelopes, 4 renderers, SKILL.md, Unix socket RPC (→ single binary)
+```
+
+### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
+
+`init` writes `system.manifest`, `tsconfig.json` (mapping `@capcli/sdk` and `@capcli/contracts` to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
+
 ```text
 workspace/
 ├── system.manifest                  # capcli_version pin, env pin, Vault backend (env | vault_cmd | host store), scale caps
+├── tsconfig.json                    # GENERATED strict TS config resolving @capcli/sdk & @capcli/contracts to .capcli/public/sdk/
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify --surface` checks drift)
-├── lib/                             # Pure stateless helpers (AST purity + LOC ceiling enforced)
-├── cells/
-│   ├── <cell_id>.ts|.py             # Single-file Cell (manifest + handle)
-│   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
-│       ├── cell.manifest            # concurrency, lifecycle, retired?, indexes[], prefetch[],
-│       │                            #   messages, subscribes[], required_rights[], turn_budget_ceiling
-│       ├── src/                     # Pure handlers + schemas (@pii/@secret tags)
-│       └── fixtures/                # Unit + regression traces (golden: true markers)
-├── resources/<resource_id>/         # Declarative HTTP(S) Io specs + sim mocks
+├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
+├── cells/                           # [lazy]
+│   ├── <cell_id>.ts                 # Single-file TypeScript Cell (fluent cell() chain)
+│   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
+│       ├── index.ts                 # cell().build() entrypoint exporting { manifest, handle, fixtures }
+│       ├── src/                     # Split pure handlers + schemas (@pii/@secret tags)
+│       └── fixtures/                # Unit + regression traces (golden: true markers)
+├── resources/<resource_id>/         # [lazy] Declarative HTTP(S) Io specs + sim mocks
 │   ├── resource.json                # egress_hosts, vault_refs, auth, operations, rate_limit, webhook, sim
 │   ├── openapi.lock.json            # Optional trimmed OpenAPI 3.0/3.1 lock (--ops subset)
 │   └── cassettes/*.jsonl            # Sim mock recordings
-├── views/
+├── views/                           # [lazy overrides; defaults served from embedded engine views]
 │   ├── overview.sql                 # Default: active cells/io/dlq, stale targets (:scope_key bound)
 │   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
 │   ├── diagnostic_trace.sql         # Default forensic causal walk
 │   ├── primitive_failures.sql       # Default DLQ/error grouping
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
-├── scenarios/*.e2e.json             # E2E tests (advance_clock_ms, mock_io, faults)
+├── scenarios/*.e2e.json             # [lazy] E2E tests (advance_clock_ms, mock_io, faults)
 └── .capcli/                         # HOST-OWNED
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, keys/, snapshots/
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/, sdk/
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts)
 ```
 
-**`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + `lib/` RW and materializes peer `Cell`s as RO contract stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
+**`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + `lib/` RW while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
 
 ---
 
@@ -323,7 +340,7 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `--lang <ts\|py> [--seed]` initializes `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, `lib/`, default `views/`, `sdk/` (`--seed` creates starter example `Cell` + `View` + scenario). Also `init worktree --scope <cell>`, `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync]`. |
+| **`init`** | `[--seed]` initializes `system.manifest`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init worktree --scope <cell>`, `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync]`. |
 | **`status`** | ≤ 200-token `whoami` + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]`), `--caps`, `--scope <cell>`, `--drift` (workspace/DB drift summary), `--receipt` (aligned receipt of last turn), `--watch` (TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). |
@@ -336,10 +353,10 @@
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
-1. **Orient:** Check `status` (`can_invoke_now`, `turn_budget`) and `views/overview.sql` before edits.
+1. **Orient:** Check `status` (`can_invoke_now`, `turn_budget`) and run `query overview` before edits.
 2. **Explore Safely:** Run CLI `query` + `emit io.<resource>.<op> --corr <id>` in `sim` via `init resource --openapi`; halt cleanly (`exit 6`) on `E_MISSING_SECRET` without asking for secrets in chat.
-3. **Contract-First Pure Reducers:** Author `cell.manifest` + schemas + `views/*.sql` + `scenarios` first (`verify --contracts-only`). Keep stateless logic in `lib/` (within LOC ceilings); use SDK `awaitReply()` + scheduled `deliver_at` timeouts for multi-step `Io` sagas.
-4. **Crystallize:** Inspect `views/subsequences.sql`; convert stabilized `corr_id` traces via `data trace <corr> --to-cell` into verified `Cell`s + `golden: true` fixtures.
+3. **Contract-First Pure Reducers:** Author `cell()` chain contracts (concurrency, state, rights, message schemas) + `views/*.sql` + `scenarios` first (`verify --contracts-only`). Keep stateless logic in `lib/` (within LOC ceilings); use SDK `awaitReply()` + scheduled `deliver_at` timeouts for multi-step `Io` sagas.
+4. **Crystallize:** Run `query subsequences`; convert stabilized `corr_id` traces via `data trace <corr> --to-cell` into verified TypeScript `cell()` `Cell`s + `golden: true` fixtures.
 5. **Verify & Apply:** Resolve `E_*` diagnostics without deleting `golden: true` fixtures; deploy via `apply`. On `exit 6`, halt and report `pending_id` or `E_MISSING_SECRET`.
 
 ---
@@ -351,17 +368,17 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Compile, Purity & Anti-Spaghetti:** AST bans (dynamic imports, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`.
-2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold subprocesses.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** TypeScript check against candidate bundle contracts, AST bans (dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.json` against `openapi.lock.json`, SSRF host rules, and sim `cassettes/*.jsonl` (in-memory only; secrets never persisted).
-4. **View SQL Proof (`sqlite3_set_authorizer` + `EXPLAIN`):** Denies `OpenWrite`, `ATTACH`, `DROP`, `ALTER`, `load_extension`, `writefile`, `readfile`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on test fixtures.
+4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
 6. **Scenarios & Reachability:** Executes `scenarios/*.e2e.json` with fault/mock injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
 
-**Output:** `registry.json` (`bundle_sha256`-addressed) + `bundle_sha256`.
+**Output:** `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`) + `bundle_sha256`.
 
 ### 5.2 OpenAPI JSON Sync (`init resource`)
 
 - **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--sync]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
 - **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only, pins `resources/<id>/openapi.lock.json` + `spec_sha256`.
-- **SSRF-validates source URL and `servers[].url`**, generates `resource.json` + typed `lib/` request/response helpers + sim mock cassettes.
+- **SSRF-validates source URL and `servers[].url`**, generates `resource.json` + `.capcli/public/sdk/contracts.d.ts` `Io` types + sim mock cassettes (consumes zero `lib/` LOC budget).
 
 ### 5.3 Apply (Atomic Cutover)
 
@@ -377,7 +394,7 @@
 | `loosening` | auto | confirm | confirm |
 | `golden_edit` *(incl. golden retire)* | confirm | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, runs `upcastState`/`upcastSignal`, verifies `VaultRef` presence, rehydrates quarantined `Cell`s (alongside `data repair <cell>`), and swaps the active bundle. `apply --reject <pending_id>` marks the staged bundle `rejected`.
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, runs `upcastState`/`upcastSignal`, verifies `VaultRef` presence, rehydrates quarantined `Cell`s (alongside `data repair <cell>`), swaps the active bundle, and promotes the bundle's `contracts.d.ts` to `.capcli/public/sdk/contracts.d.ts`. `apply --reject <pending_id>` marks the staged bundle `rejected`.
 
 **Replay:** Under **current policy**, not historical. Result-hash comparison. Live `prod` `Io` ops require `--confirm` under a `human` `Permit`.
 
@@ -403,11 +420,11 @@
 ### Day-1 (`v1` Cohesive Core)
-- Single-writer SQLite Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`).
-- Cold `stdin → stdout` JSON subprocess worker (`stderr` logs, outer host confinement, AST purity + double-run determinism, SDK JCS + clock/RNG bans, `HMAC` `ctx.uuid`).
-- Single JSON `Cell` storage + manifest expression indexes; SDK `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
+- Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
+- TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
+- Fluent Elysia-style `cell()` TS SDK + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + declarative `resources/*.json` + OpenAPI lock import + sim cassettes + webhook ingress (`taint: untrusted`).
-- Unified `View` engine (`sqlite3_set_authorizer` read-only proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI (`--json` envelope, 4 human renderers, local `attention_cursors`, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default `views/`, `data trace --to-cell|--to-scenario`).
+- Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
+- 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 human renderers, local `attention_cursors`, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
@@ -424,7 +441,7 @@
 | Term | Definition |
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
-| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources`, `views`, `system.manifest`, OpenAPI locks) in `.capcli/public/bundles/<bundle_sha256>/`. |
+| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources`, `views`, `system.manifest`, OpenAPI locks, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
@@ -444,7 +461,7 @@
 | `upcastSignal` | Optional pure function exported by a `Cell` to upgrade queued `Signal` payloads across `schema_ver` migrations during `apply`. |
 | `upcastState` | Optional pure function exported by a `Cell` to upgrade persisted `cells.json_state` rows across `schema_ver` migrations during `apply`. |
 | `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in host memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
 | `view_fence` | Optimistic precondition `(view_id, params, expected_hash)` verified atomically at Pre-Turn Gate. |
-| `Working Slice` | Dev-tooling slice (`--scope <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `registry.json` stubs. |
+| `Working Slice` | Dev-tooling slice (`--scope <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |
```


```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -27,7 +27,7 @@
 ### Layer Dependency (Strict, Never Fused)
 
 ```text
-Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, local client cursors)
+Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers)
     ↓ calls
 Governance (verify, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
@@ -72,7 +72,7 @@
 - **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`. Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime JIT schema compilers (`new Function`/`eval`) inside cold workers.
 - **Type-Safe Fluent Chain SDK:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), `ctx.send`/`ctx.io` target literals, and `s.*` closed schemas (`additionalProperties: false` + `@pii`/`@secret` tags) from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
-- **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.json`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
+- **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.ts`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
 - **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
@@ -151,7 +151,7 @@
 - **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]`.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, read_epoch, stale_snapshot? }`.
-- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/` + `views/` (`view_sha256` per view) + `system.manifest` + OpenAPI locks. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -234,7 +234,7 @@
 
 *(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
 
-- **`resources/<id>/resource.json`:** Declares explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>.delivery` (`idempotent | at_most_once`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), `sim` mode (`sandbox | mock | dry-run | prod-only` + `cassettes/*.jsonl`), and optional `webhook` (`signature_header`, `hmac_sha256 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key`, `permit_id` stamped `taint: untrusted`).
+- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), `sim` mode (`sandbox | mock | dry-run | prod-only` + inline mock stubs or `capcli.db` `journal` replay), and optional `webhook` (`signature_header`, `hmac_sha256 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key`, `permit_id` stamped `taint: untrusted`).
 - **Request & Wire-Edge Security:** `Io.request` supplies a relative `path` joined strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`), optional `query`/`headers`/`body`/`blob_ref`. Execution follows: `1. Call quota & turn_budget check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & scrub raw secrets (exit 5 on leak)`.
 - **Idempotency, Replies & `429`:** `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried). `idempotent` failures retry up to `max_attempts`, then emit a structured error `Signal` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook HTTP Edge (`up`):** Returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes.
@@ -278,10 +278,7 @@
 │       ├── index.ts                 # cell().build() entrypoint exporting { manifest, handle, fixtures }
 │       ├── src/                     # Split pure handlers + schemas (@pii/@secret tags)
 │       └── fixtures/                # Unit + regression traces (golden: true markers)
-├── resources/<resource_id>/         # [lazy] Declarative HTTP(S) Io specs + sim mocks
-│   ├── resource.json                # egress_hosts, vault_refs, auth, operations, rate_limit, webhook, sim
-│   ├── openapi.lock.json            # Optional trimmed OpenAPI 3.0/3.1 lock (--ops subset)
-│   └── cassettes/*.jsonl            # Sim mock recordings
+├── resources/<resource_id>.ts       # [lazy] Typed resource() Io spec + pinned OpenAPI lock + inline sim mocks
 ├── views/                           # [lazy overrides; defaults served from embedded engine views]
 │   ├── overview.sql                 # Default: active cells/io/dlq, stale targets (:scope_key bound)
 │   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
@@ -289,7 +286,7 @@
 │   ├── primitive_failures.sql       # Default DLQ/error grouping
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
-├── scenarios/*.e2e.json             # [lazy] E2E tests (advance_clock_ms, mock_io, faults)
+├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
 └── .capcli/                         # HOST-OWNED
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts)
@@ -312,7 +309,6 @@
 
 - `exit_code` and `state_modified` are **derived** from execution outcome, never stored independently.
 - **Affordances:** Present on `exit 0` only; includes `risk`; absence alters no exit or payload byte.
-- **Client Attention (Surface-Local):** CLI tracks per-session `attention_cursors` in local client state (`.capcli/client_cursors.json`), never in `capcli.db`; omitted from output when zero unacked alerts exist.
 - **KV-Cache-Stable Ordering:** Deterministic field order across `--json` envelopes (stable prefix; volatile timestamps/cursors at tail).
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
 - **4 Human CLI Archetypes:** `Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`. CLI terminal rendering bans Markdown/ASCII table pipes (`|`).
@@ -370,10 +366,10 @@
 Stages:
 1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** TypeScript check against candidate bundle contracts, AST bans (dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
-3. **Resources & OpenAPI:** Validate `resources/*.json` against `openapi.lock.json`, SSRF host rules, and sim `cassettes/*.jsonl` (in-memory only; secrets never persisted).
+3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and inline sim mocks—in-memory only; secrets never persisted).
 4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
-6. **Scenarios & Reachability:** Executes `scenarios/*.e2e.json` with fault/mock injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
+6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
 
 **Output:** `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`) + `bundle_sha256`.
@@ -382,8 +378,8 @@
 
 - **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--sync]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
-- **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only, pins `resources/<id>/openapi.lock.json` + `spec_sha256`.
-- **SSRF-validates source URL and `servers[].url`**, generates `resource.json` + `.capcli/public/sdk/contracts.d.ts` `Io` types + sim mock cassettes (consumes zero `lib/` LOC budget).
+- **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only and pins schemas + `spec_sha256` inside `resources/<id>.ts`.
+- **SSRF-validates source URL and `servers[].url`**, generates `resources/<id>.ts` (config + locked schemas + inline sim mock stubs) + `.capcli/public/sdk/contracts.d.ts` `Io` types (consumes zero `lib/` LOC budget).
 
 ### 5.3 Apply (Atomic Cutover)
 
@@ -424,9 +420,9 @@
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
 - Fluent Elysia-style `cell()` TS SDK + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
-- Unified `Io` HTTP(S) driver + declarative `resources/*.json` + OpenAPI lock import + sim cassettes + webhook ingress (`taint: untrusted`).
+- Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 human renderers, local `attention_cursors`, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
@@ -441,13 +437,13 @@
 | Term | Definition |
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
-| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources`, `views`, `system.manifest`, OpenAPI locks, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
+| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
 | `identity_path_mismatch` | Import rejection when source world identity ≠ target *(v2, exit 3)*. |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.actor_meta_json`. |
-| `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 JSON subset (`≤ 20` ops) in `resources/<id>/openapi.lock.json`. |
+| `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
 | `principal` | `Permit` identity class: `human \| agent \| system`. |
 | `read_epoch` | `max(state_epoch)` across `cells` rows scanned by a `View`; `stale_snapshot` warns if `< current state_epoch`. |
 | `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
```



Three remaining inconsistencies caught on full-spec sweep:
1. **Socket permission deadlock + `SO_PEERCRED`:** `agent` UID cannot traverse `0700` `.capcli/private/`, so `capcli.sock` must live in `.capcli/public/` (`0666`), and `Bun.serve({ unix })` does not expose `SO_PEERCRED` (`Bun.listen` + `bun:ffi` on Linux or `Permit`-only auth).
2. **Lazy `views/` in `verify`:** `verify` Stage 4 must resolve `prefetch[]` against embedded default views when `workspace/views/` is absent.
3. **Single-file fluent LOC + `data trace` output:** `≤ 400 handler LOC` must explicitly exclude `fixtures` inside `cells/<id>.ts`, and `data trace` emits `.ts`.

Final patch on top of previous patches:

```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -43,7 +43,7 @@
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
-   - `.capcli/public/` (`bundles/`, `sdk/`) is `0755` owned by `capcli` UID, read-only to `agent` UID.
-   - Agents interact with live state strictly via `capcli` RPC over a local Unix socket verified via `SO_PEERCRED`.
+   - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed).
+   - Agents interact with live state strictly via `capcli` RPC over `.capcli/public/capcli.sock` (authenticated via `Permit` token; optional OS peer-UID check via `Bun.listen` + `bun:ffi` `SO_PEERCRED` on Linux).
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
@@ -91,7 +91,7 @@
   - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
   - Optional pure exports `upcastState(old_ver, state) → new_state` and `upcastSignal(old_ver, payload) → new_payload` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` atomically during `apply`.
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
-  - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler LOC, `≤ 12` declared outbound `required_rights`.
+  - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler/upcast LOC (excluding `fixtures`), `≤ 12` declared outbound `required_rights`.
   - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `awaitReply()` helpers over these primitives.
 
 ### 1.2 `Signal` (Unified Causal Message)
@@ -289,7 +289,7 @@
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
 └── .capcli/                         # HOST-OWNED
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, keys/, snapshots/
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts)
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
 **`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + `lib/` RW while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
@@ -349,8 +349,8 @@
 | **`verify [<cell>]`** | Offline truth gate (`--contracts-only`, `--scope <cell>`, `--sim`, `--surface`) — see §5. |
 | **`apply [<sha>]`** | Atomic `Bundle` cutover (`--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <id>`, `grant`, `revoke --dry-run → --confirm`, `secret set <vault_ref>` (TTY/stdin out-of-band secret provisioning; never touches `journal`). |
-| **`data`** | `backup <dir>`, `restore <snap_id>`, `trace <corr> --to-cell\|--to-scenario`, `repair <cell>` (un-quarantines `cells.status` to `active`), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + local Unix socket (`SO_PEERCRED`); `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; *(v2)* `mcp` stdio wrapper. All agent CLI commands route over the Unix socket when `.capcli/private/` is `0700`. |
+| **`data`** | `backup <dir>`, `restore <snap_id>`, `trace <corr> --to-cell\|--to-scenario` (emits TypeScript `cells/*.ts` or `scenarios/*.ts`), `repair <cell>` (un-quarantines `cells.status` to `active`), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; *(v2)* `mcp` stdio wrapper. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
@@ -367,7 +367,7 @@
 1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** TypeScript check against candidate bundle contracts, AST bans (dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and inline sim mocks—in-memory only; secrets never persisted).
-4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
+4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
 6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
```

That closes every remaining contradiction in the spec.



```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -70,8 +70,8 @@
 handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint})
   → Effect[]
 ```
 
-- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. Rejects `undefined`, `NaN`, `Infinity`, `BigInt`, `-0`. Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime JIT schema compilers (`new Function`/`eval`) inside cold workers.
-- **Type-Safe Fluent Chain SDK:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), `ctx.send`/`ctx.io` target literals, and `s.*` closed schemas (`additionalProperties: false` + `@pii`/`@secret` tags) from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined`, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `optional`, `nullable`, `.pii()`, `.secret()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and `@pii`/`@secret` metadata—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
 - **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.ts`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
 - **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
@@ -205,7 +205,7 @@
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
 3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
-4. Validate output schemas & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
+4. Validate output schemas (Host zero-codegen JSON Schema validator) & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
 **Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
 
@@ -255,10 +255,10 @@
 ```text
 capcli/
 └── packages/
-    ├── sdk/                         # Pure TS fluent cell() chain, s.* DSL, awaitReply(), stdin→stdout harness (zero I/O)
-    ├── engine/                      # bun:sqlite store, dispatcher, Io HTTP driver, cold Bun runner, scrubbers
-    ├── governance/                  # verify (AST/SQL/determinism/Bun.build), apply matrix, snapshots, thrash breaker
-    └── cli/                         # 10 verbs, JSON envelopes, 4 renderers, SKILL.md, Unix socket RPC (→ single binary)
+    ├── sdk/                         # 0 deps: fluent cell() chain, static s.* JSON Schema DSL, strict JCS, awaitReply(), stdin→stdout harness
+    ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
+    ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
+    └── cli/                         # 0 deps: node:util parseArgs, Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md (→ single binary)
 ```
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
@@ -324,10 +324,10 @@
 
 ### 4.3 Token Cage (Composed)
 
-- L1 (`status` / `whoami` snapshot): ≤ 200 tokens
-- L2 (`status --caps`): ≤ 150 tokens total (`entry ≤ 30`, default `limit 5`)
-- L3 (`inspect`/`query` leaves): ≤ 500 tokens (`{ items, pagination }`)
-- Machine JSON envelope (`--json` / *v2* MCP): ≤ 16 KB (`--pick`/`--out` escape)
+- L1 (`status` / `whoami` snapshot): ≤ 200 tokens (`≤ 700` chars)
+- L2 (`status --caps`): ≤ 150 tokens total (`≤ 525` chars; `entry ≤ 30` tokens, default `limit 5`)
+- L3 (`inspect`/`query` leaves): ≤ 500 tokens (`≤ 1,750` chars; `{ items, pagination }`)
+- Machine JSON envelope (`--json` / *v2* MCP): ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick`/`--out` escape)
 
 ### 4.4 Ten Verbs
 
@@ -364,10 +364,10 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** TypeScript check against candidate bundle contracts, AST bans (dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** `typescript` compiler API typecheck against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and inline sim mocks—in-memory only; secrets never persisted).
-4. **View SQL Proof (Single-Statement `SELECT`/`WITH` Parser + `{ readonly: true }`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; whitelists single-statement `SELECT` / `WITH ... SELECT` ASTs only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; proves A/B tenant isolation on a `{ readonly: true }` fixture DB.
+4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
 6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
@@ -420,9 +420,9 @@
 - Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
-- Fluent Elysia-style `cell()` TS SDK + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
+- Zero-dep fluent Elysia-style `cell()` + static `s.*` TS SDK + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
+- Zero-dep 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, default embedded `views/`, `data trace --to-cell|--to-scenario`).
```



```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -71,7 +71,7 @@
 ```
 
 - **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined`, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
-- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().state(s.object(...)).index(...).rights([...]).prefetch(...).on(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `optional`, `nullable`, `.pii()`, `.secret()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and `@pii`/`@secret` metadata—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).partitioned(...)|stateless()|singleton().limits(...).state(s.object(...)).indexes([...]).rights([...]).messages({...}).on(...).subscribes(...).upcastState(...).upcastSignal(...).fixtures(...).build()`) progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy metadata (`@pii`, `@secret`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
 - **Cross-Cell "Eden" Contracts:** `verify` emits bundle-scoped `contracts.d.ts` from `registry.json`, `views/*.sql`, and `resources/*.ts`; `apply` and `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` so `ctx.send()`, `prefetch[]`, and `ctx.io()` type-check across Cells with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = `HMAC(permit_id, signal_id, op_seq)` — deterministic, seedless.
 - **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` (zero `node_modules` leakage), dynamic `cell()` builder control flow (loops/branches/computed keys), Elysia-style middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
@@ -84,11 +84,11 @@
 - **One Storage Model (`JSON` + Expression Indexes):**
   - Stateful `CellInstance`s (`partitioned(partition_by)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
   - Multi-row invariants lift `partition_key` to the invariant boundary (e.g., `ledger_id`) inside one JSON document.
-  - Fast relational lookups use manifest-declared **SQLite expression indexes** (`json_extract(json_state, '$.status')`) queried via `View`s.
-  - `@pii` and `@secret` schema annotations drive redaction and synthesis uniformly.
+  - Fast relational lookups declare inline `.index()` tags on `s.*` fields or bulk `.indexes([...])` JSON path tuples (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
+  - `@pii`, `@secret`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, and code-derived ontology generation uniformly.
 - **Manifest & Lifecycle:**
-  - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
+  - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `require_right?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
   - Optional pure exports `upcastState(old_ver, state) → new_state` and `upcastSignal(old_ver, payload) → new_payload` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` atomically during `apply`.
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
   - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler/upcast LOC (excluding `fixtures`), `≤ 12` declared outbound `required_rights`.
@@ -134,7 +134,7 @@
   - `human`: authenticated via `root.key`/TTY; clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key`; bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on mutating CLI `emit`.
   - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks).
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<target>`, `view:<id>`, `io:<resource_id>`, `secret:<vault_ref>`, `approve:<gate>`.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<target>`, `view:<id>`, `io:<resource_id>`, `secret:<vault_ref>`, `approve:<gate>` (gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`).
 - **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target or schema field marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`) unless transformed or approved by a `clean` principal.
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. CLI `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
 - **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued `Signal`s settle as `cancelled_revoked`.
@@ -151,7 +151,7 @@
 - **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]`.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, read_epoch, stale_snapshot? }`.
-- **Static Registry & Hash Lattice:** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`, `<60`-token summaries; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, extracted `status` state transitions, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -202,7 +202,7 @@
 
 **Admission vs Pre-Turn Gate:** Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit` and `precondition` asynchronously before executing the turn.
 
-1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
+1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
 3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
 4. Validate output schemas (Host zero-codegen JSON Schema validator) & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
@@ -364,12 +364,12 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** `typescript` compiler API typecheck against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** `typescript` compiler API typecheck against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, static state-transition edge extraction, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and inline sim mocks—in-memory only; secrets never persisted).
 4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
 5. **Live Snapshot & Drift:** `upcastState` / `upcastSignal` dry-run against `VACUUM INTO` snapshot + `PRAGMA` drift check + safe `retire` check (on `cell.manifest.retired: true` or cell removal: `0` queued `signals`, `0` `pending` `io_outbox`, `0` surviving inbound edges).
-6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
+6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views, unresolved `s.ref()` targets, and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
 7. **Anti-Cheating & Surface Conformance:** When an applied bundle exists, diff against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit); `verify --surface` checks `SKILL.md` drift + JSON envelope token cage + zero banned flags.
 
 **Output:** `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`) + `bundle_sha256`.
@@ -394,7 +394,7 @@
 | `loosening` | auto | confirm | confirm |
 | `golden_edit` *(incl. golden retire)* | confirm | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, runs `upcastState`/`upcastSignal`, verifies `VaultRef` presence, rehydrates quarantined `Cell`s (alongside `data repair <cell>`), swaps the active bundle, and promotes the bundle's `contracts.d.ts` to `.capcli/public/sdk/contracts.d.ts`. `apply --reject <pending_id>` marks the staged bundle `rejected`.
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`). Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, runs `upcastState`/`upcastSignal`, reconciles partial SQLite expression indexes (`CREATE INDEX` / drop stale `idx_cell_*`), verifies `VaultRef` presence, rehydrates quarantined `Cell`s (alongside `data repair <cell>`), swaps the active bundle, and promotes the bundle's `contracts.d.ts` to `.capcli/public/sdk/contracts.d.ts`. `apply --reject <pending_id>` marks the staged bundle `rejected`.
 
 **Replay:** Under **current policy**, not historical. Result-hash comparison. Live `prod` `Io` ops require `--confirm` under a `human` `Permit`.
 
@@ -420,7 +420,7 @@
 - Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
-- Zero-dep fluent Elysia-style `cell()` + static `s.*` TS SDK + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing; single JSON `Cell` storage + manifest expression indexes; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS.
+- Zero-dep fluent Elysia-style `cell()` + static `s.*` TS SDK (`s.ref`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `awaitReply()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` CAS + inbound `require_right` gating.
 - Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
```

Five minor inconsistencies caught on final audit against the SDK chain and closed lists:
1. `ctx` signature in §1.1 lacked `corr_id`, `epoch`, `partition_key`, and per-message `messages[msg].prefetch[]` (which both enables zero-annotation TS inference and skips unused View queries at runtime).
2. Static AST extraction of `status` transitions across helper functions is brittle; replace with explicit optional `transitions[]` on `messages` verified against `fixtures`/`scenarios`.
3. Webhook ingress in §2.8 needs `scope_key | scope_key_from` for multi-tenant payload routing.
4. `message.require_right` denial must explicitly map to existing closed code `E_CONTRACT_VIOLATION` (`exit 2`).
5. Sync §0 (`fixtures/` wording) and §6 (`≤ 400 handler/upcast LOC`).

```diff
--- a/SPEC.md
+++ b/SPEC.md
@@ -17,7 +17,7 @@
 ### Operating Loop (`Explore → Crystallize → Sleep`)
 
 1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and `emit io.<resource>.<op>` in `sim` mode (configured from OpenAPI lock imports) tagged with `--corr`. Every probe records atomically to `journal`.
-2. **Crystallize:** Stabilized `corr_id` patterns surfaced by `query subsequences` are extracted (`data trace <corr> --to-cell`), compiled into deterministic TypeScript `cell()` `Cell`s + `fixtures/`, verified offline, and pinned with `golden: true`.
+2. **Crystallize:** Stabilized `corr_id` patterns surfaced by `query subsequences` are extracted (`data trace <corr> --to-cell`), compiled into deterministic TypeScript `cell()` `Cell`s (with `golden: true` fixtures), verified offline, and pinned.
 3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.
 
 ### Layer Dependency (Strict, Never Fused)
@@ -67,7 +67,7 @@
 ### 1.1 `Cell` (Pure Bounded-State Reducer / Virtual Actor)
 
 ```text
-handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint})
+handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint, corr_id, epoch, partition_key})
   → Effect[]
 ```
 
@@ -87,7 +87,7 @@
   - Fast relational lookups declare inline `.index()` tags on `s.*` fields or bulk `.indexes([...])` JSON path tuples (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
   - `@pii`, `@secret`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, and code-derived ontology generation uniformly.
 - **Manifest & Lifecycle:**
-  - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `require_clean?`, `require_right?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
+  - The extracted `manifest` declares `concurrency` (`stateless | partitioned(partition_by) | singleton`), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, `prefetch[]` (`View` + param bindings from `signal.payload`/`scope_key`), `messages` (`schema`, `prefetch?`, `require_clean?`, `require_right?`, `transitions?`, `on_expired_dedup?: reject | allow`), `subscribes[]`, `required_rights[]`, `turn_budget_ceiling?`, `wire_bytes_ceiling?`, `on_max_attempts` (`pause | dlq`).
   - Optional pure exports `upcastState(old_ver, state) → new_state` and `upcastSignal(old_ver, payload) → new_payload` (subject to AST purity bans) upgrade persisted `cells` and queued `signals` atomically during `apply`.
   - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
   - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 400` handler/upcast LOC (excluding `fixtures`), `≤ 12` declared outbound `required_rights`.
@@ -134,7 +134,7 @@
   - `human`: authenticated via `root.key`/TTY; clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key`; bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on mutating CLI `emit`.
   - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks).
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<target>`, `view:<id>`, `io:<resource_id>`, `secret:<vault_ref>`, `approve:<gate>` (gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`).
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<target>`, `view:<id>`, `io:<resource_id>`, `secret:<vault_ref>`, `approve:<gate>` (gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`).
 - **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target or schema field marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`) unless transformed or approved by a `clean` principal.
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. CLI `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
 - **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued `Signal`s settle as `cancelled_revoked`.
@@ -151,7 +151,7 @@
 - **Mandatory `:scope_key` Binding:** Bound at `PREPARE` time using `(:scope_key = '*' OR scope_key = :scope_key)` against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, operational `inspect` (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]`.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, read_epoch, stale_snapshot? }`.
-- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, extracted `status` state transitions, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -202,7 +202,7 @@
 
 **Admission vs Pre-Turn Gate:** Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit` and `precondition` asynchronously before executing the turn.
 
-1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
-2. Hydrate `cells` JSON + execute `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
+1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
+2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
 3. Spawn pure pre-bundled Bun subprocess (`bun run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
 4. Validate output schemas (Host zero-codegen JSON Schema validator) & rights → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
@@ -234,7 +234,7 @@
 
 *(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), `sim` mode (`sandbox | mock | dry-run | prod-only` + inline mock stubs or `capcli.db` `journal` replay), and optional `webhook` (`signature_header`, `hmac_sha256 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key`, `permit_id` stamped `taint: untrusted`).
+- **`resources/<id>.ts`:** Typed `resource(id)` builder declaring explicit `egress_hosts[]`, `vault_refs[]`, `base_url`, `auth` (`bearer | basic | hmac`), `operations.<op>` (`delivery: idempotent | at_most_once`, pinned OpenAPI 3.0/3.1 JSON schemas + `spec_sha256`), `rate_limit` (`calls_per_min`, `calls_per_month`—zero currency units), `sim` mode (`sandbox | mock | dry-run | prod-only` + inline mock stubs or `capcli.db` `journal` replay), and optional `webhook` (`signature_header`, `hmac_sha256 | rfc_standard | ed25519`, `tolerance_seconds`, `target`, `scope_key | scope_key_from`, `permit_id` stamped `taint: untrusted`).
 - **Request & Wire-Edge Security:** `Io.request` supplies a relative `path` joined strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`), optional `query`/`headers`/`body`/`blob_ref`. Execution follows: `1. Call quota & turn_budget check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & scrub raw secrets (exit 5 on leak)`.
 - **Idempotency, Replies & `429`:** `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried). `idempotent` failures retry up to `max_attempts`, then emit a structured error `Signal` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook HTTP Edge (`up`):** Returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes.
@@ -364,7 +364,7 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** `typescript` compiler API typecheck against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler LOC, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, static state-transition edge extraction, and pre-bundles Cells into standalone `.js` via `Bun.build`.
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** `typescript` compiler API typecheck against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk`, dynamic `cell()` control flow, `.use()`/middleware hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 400` handler/upcast LOC excluding `fixtures`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), advisory shape lints (`params ≤ 8`, `complexity ≤ 10`), `executed ⊆ declared`, and pre-bundles Cells into standalone `.js` via `Bun.build`.
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `bun run` subprocesses over pre-bundled `.js`.
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and inline sim mocks—in-memory only; secrets never persisted).
 4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against embedded default views + workspace `views/*.sql` overrides; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT` + keyset pagination; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
@@ -413,7 +413,7 @@
 | Execution & Retry bounds | `timeout_ms` default **10,000 ms**; `lease_ttl_ms` default **30,000 ms**; `max_attempts` default **3**; `max_prefetch_bytes` default **1 MB**; `max_call_egress_bytes` **5 MB**. |
 | Write-txn lock ceiling | **≤ 50 ms**; WAL checkpoint target **< 100 MB**. |
 | DLQ & GC | DLQ: **1,000 items / 30 days / FIFO**; `tombstone_grace_ms`: **24h**; `dedup_ttl_ms`: **7d**; `blobs`: **10 MB** max upload / **300,000 ms** GC grace. |
-| Code / Schema ceilings | ≤ 10 msg types/Cell; ≤ 400 handler LOC; ≤ 300 LOC/`lib/` file; ≤ 1,500 total `lib/` LOC; ≤ 12 outbound rights; `max_indexes` default **8**/Cell; `max_webhook_payload_bytes` default **1 MB**. |
+| Code / Schema ceilings | ≤ 10 msg types/Cell; ≤ 400 handler/upcast LOC (excluding `fixtures`); ≤ 300 LOC/`lib/` file; ≤ 1,500 total `lib/` LOC; ≤ 12 outbound rights; `max_indexes` default **8**/Cell; `max_webhook_payload_bytes` default **1 MB**. |
 | Thrash cutoff | **5** identical denials. |
 | Token cage | 200 / 150 / 500 / 16 KB. |
```

