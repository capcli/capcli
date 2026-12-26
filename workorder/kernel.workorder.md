**`x = 3`** (never hand-edit `docs/package-graph.md`; regenerate it via `bun run scripts/gate/package-graph.ts`).

- **Part 1/3:** `docs/capcli.architecture.md` *(below)*
- **Part 2/3:** `docs/capcli.project-structure.md`
- **Part 3/3:** `docs/capcli.demo.md` + regeneration note

---

### Part 1/3 — `docs/capcli.architecture.md`

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -1,7 +1,7 @@
 # `capcli` — Canonical Architecture Specification (v1.0)
 
 > **Status:** Day-1 Canonical Baseline  
-> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `Bun`/`bun:sqlite` + `Pure TypeScript Subprocess SDK`)  
+> **Scope:** Single-Node Userspace Microkernel (`capcli-k` + Multi-Call Default Servers + Polyglot Capability IPC + `Pure TypeScript Subprocess SDK`)  
 > **Identity:** Userspace durable actor runtime on Bun. Single node. Zero OS-kernel, polyglot, or real-time ambitions.  
 > **Platforms:** Linux, macOS, Windows. Every `0600`/`0700` mode in this spec is a POSIX claim; Windows has no POSIX modes and the equivalent restriction is an owner-only ACL (see README, Windows). No Windows claim in this spec asserts a POSIX mode.
 
@@ -34,15 +34,27 @@
 ### Layer Dependency (Strict, Never Fused)
 
 ```text
-Surface    (CLI + MCP via @capcli/client transport, SKILL.md, control-plane renderers, @dyffr sync cache, operational views)
-    ↓ calls
-Governance (verify stages, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
-    ↓ gates
-Engine     (cells, signals, io_outbox, blobs, applied_bundles, permits, views, journal, WalMirror, subprocess runner, capcli.db)
+                    CLI / MCP (Agent & Steward)
+                                │
+                        surface-server   (@dyffr, SKILL.md, token cage, redact)
+                                │
+══════ Uniform Capability IPC Bus (unix:// 0700+SO_PEERCRED | Win Pipe+DACL | in-proc pipe) ══════
+  │                │                 │                   │                    │
+capcli-k       io-server         gov-server       sql-view-server      polyglot peers
+(cells,        (vault.key,       (signing key,    (RO SQLite pool;     (ViewServer /
+ signals,       HTTP+SSRF,        tsc, OpenAPI,    sole prefetch[]      headless log.tail
+ outbox table,  webhooks,         verify, apply,   source)              sinks; optional
+ journal,       /metrics,         pending_applies)                      presence-server)
+ blobs,         leak scan)
+ permits,
+ sched/workers)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/surface` (`Surface`); `status --caps` and `inspect <cell> --turns` project over `registry.json` × live state × journal through the same `@dyffr` baseline codec, while `inspect <cell>`, `inspect <turn_id>`, and `inspect <corr>` remain static registry/journal drills. The `capcli` implementation ships as eight workspace packages (`packages/protocol`, `packages/runtime`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/surface`, `packages/client`, `packages/cli`; generated graph and counts in `docs/package-graph.md`); `@capcli/protocol` and `@capcli/sdk` run on Node `>=18` and Bun `>=1.2.15`, the rest are Bun `>=1.2.15` only. Package DAG is strict and acyclic: `protocol -> runtime -> sdk -> engine -> governance -> surface -> client -> cli` (each package depends only on earlier layers it declares; `sdk` and `runtime` each depend only on `protocol`, `client` on `protocol` + `runtime`). Only `packages/runtime/src/*.adapter.ts` may import `node:*`/`bun:*` (`bun:sqlite` only in `runtime/src/sqlite.adapter.ts`); every other package routes I/O through `@capcli/runtime` capability APIs. The fat `capcli` bin (local + remote) compiles via `bun build --compile`; the thin `capcli-remote` bin (`@capcli/cli`, over the `@capcli/client` shell whose deps are `@capcli/protocol` + `@capcli/runtime` + `@dyffr/contracts` only) requires `--rpc-addr`/`CAPCLI_ENDPOINT`/`.capcli-root` profile and rejects `init`/`up`. Surface materializes `protocol`/`sdk` sources (plus the generated `contracts.d.ts` augmentation of `@capcli/sdk`) from its shipped `assets/`; governance ships `assets/ts-lib/` (`lib.*.d.ts` + sha256 manifest, `typescript` exact-pinned). Package exports: `bun` → `src`, `default` → bundled ESM `dist`, `types` → `dist` d.ts with NodeNext specifiers; `@capcli/sdk` `worker` condition → `dist/worker.wire.js`. All packages: `publishConfig.access: public`, repository `capcli/capcli`, `files: dist + src` (+ `assets` for governance/surface), `prepack` rebuilds the package via `scripts/build-packages.ts` when present in the monorepo and is a no-op in an installed tree, verified by `verify:pack` (pack + smoke-install outside the monorepo). No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision. `@dyffr/*` is exact-pinned `1.0.0` external scope; `@dyffr/contracts` is the external transport/codec contract, distinct from the augmentable app contracts that live in `@capcli/sdk` (`src/contracts.types.ts`: the five Eden map interfaces `CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`, shadowed by generated `contracts.d.ts` declaring `declare module "@capcli/sdk"`); `packages/protocol` is the zero-dependency root package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. The `@dyffr` edge is isolated to two packages: `packages/surface` consumes `@dyffr/{codec,contracts,merkle,viewsig}` and `packages/client` consumes `@dyffr/contracts` only (zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability and `deliver_at`); `packages/cli` holds zero `@dyffr` dependencies and drives CLI (`serveTransportCli`, in `client`) and MCP (`serveMcp`) through `client`/`surface`. `packages/protocol`, `packages/runtime`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr` identifiers (gate-enforced), `CBOR`, or `BLAKE3` dependencies.
+The kernel (`capcli-k`) owns exactly four indivisible mechanisms: `log` (`cells`, `signals`, `io_outbox` rows, `journal`, `blobs`), `cap` (`permits`), `sched` (leases, preconditions, cold pure workers), and `bus` (capability-authenticated IPC routing). It holds **zero** `vault.key`, **zero** `bundle-signing.key`, **zero** `dyffr_hmac.key`, **zero** HTTP/TLS egress, **zero** UX cursors, **zero** prompt copy, and **zero** build tooling. `io-server`, `sql-view-server`, `gov-server`, `surface-server`, and third-party polyglot servers are equal-citizen userspace peers speaking the single IPC protocol; `sql-view-server` opens `capcli.db` `{ readonly: true }`, and `gov-server` commits cutovers strictly via `bundle.swap` (never mutating `runtime_meta.write_seq` via `pending_applies`). Default servers ship inside the single multi-call `dist/capcli` binary (`capcli __svc io|view|gov|surface`). The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and `@dyffr` sync cache (`<state>/private/surface_sync.db`) ship exclusively in `packages/surface`. `capcli` workspace packages and exact DAG edges are generated in `docs/package-graph.md`; `@capcli/protocol`, `@capcli/sdk`, and `@capcli/wire` run on Node `>=18` and Bun `>=1.2.15`, the rest are Bun `>=1.2.15` only. Only `packages/runtime/src/*.adapter.ts` may import `node:*`/`bun:*` (`bun:sqlite` only in `runtime/src/sqlite.adapter.ts`). `@dyffr/*` stays isolated to `surface` and `client`; zero `dyffr` identifiers, `CBOR`, or `BLAKE3` appear below `surface`. Zero Rust/native dependencies live in `packages/*`.
+
+`@capcli/sdk` (`src/contracts.types.ts`) owns six augmentable map interfaces shadowed by generated `contracts.d.ts` (`declare module "@capcli/sdk"`): `CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views` (SQL views eligible for `Cell.prefetch[]`), and `ExternalViews` (`ViewServer` read overlays, excluded from `Cell.prefetch[]`).
 
 ### Threat Model (Two Isolation Zones)
+### Threat Model (Three Isolation Zones)
 
@@ -63,6 +75,11 @@
    - ... `VaultRef`s (`vault://*`) resolve from env ...
+3. **Userspace Server Isolation Boundary (`profile: "embedded" | "isolated"` in `instance.json`):**
+   - Two unrestricted processes under one OS UID cannot isolate files. `profile` declares the enforcement tier explicitly (no kernel modifications required):
+   - `embedded` (default in `dev`/`sim`): single supervised process group over in-process/pipe channels; cooperative hygiene only (not a security boundary).
+   - `isolated` (required in `prod` and for external binaries): standard OS userspace confinement — separate unprivileged UIDs (or container/OS sandbox `bwrap` / `sandbox-exec` / Windows restricted token + DACL), owner-only `0700` socket dirs, `rlimit`/Job Objects, per-boot ephemeral `CAPCLI_CHAN_TOKEN` + `SO_PEERCRED`/pipe PID check, and mandatory `bin_sha256` pin on external `servers[]`. File ownership splits strictly: `capcli-k` alone owns `capcli.db` + `root.key`; `io-server` alone owns `vault.key`; `gov-server` alone owns `bundle-signing.key`; `surface-server` alone owns `dyffr_hmac.key`. External peers physically receive `EACCES` on `capcli.db` and all keys.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -80,7 +97,7 @@
 
 - **Subprocess ABI & Pre-Bundled Execution:** ...
-- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder ... `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` ...
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder ... `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `opaque`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`, `.meta(k, v)`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` except explicit `s.opaque()` (bounded JCS blob, **banned** from SQL projection and `view_fence`, validated in pure handlers against data-defined schema `Cell`s). `.meta(key, value)` is static passthrough written verbatim into `registry.json` with zero kernel semantics.
 - **Cross-Cell "Eden" Contracts:** ...
@@ -152,7 +169,7 @@
 - **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `view:<id>` (including `view:drift` and `view:resource:<id>`), `io:<resource_id>[.<op>]`, `approve:<gate>`, `verify`, `apply`, and `blob:put` (scoped wildcards `emit:*`/`io:*`/`view:*`/`approve:*` and suffix `.*` supported; bare `*` is the internal root `Permit` right only and is rejected at `permit grant`; ...
+  - Microkernel peer rights reuse the same single grammar: `view:journal` (`log.snapshot` + `log.tail`), `view:<provider>.<view>` (`query.route`), `outbox:claim:<resource>` (`io-server` lease/complete), and `bundle:swap` (`gov-server` cutover). (`ephemeral:<chan>` applies solely to an optional standalone `presence-server` outside `capcli-k`.) External peer write-backs authenticate via `public/capcli.sock` with an attenuated `Permit` (`taint: untrusted`, or max causal `commit_seq` taint) targeting explicitly declared `requireClean: false` bridge messages with mandatory `srv:<id>:<commit_seq>` dedup key.
 
 ### 1.5 `View` (Unified Scoped Read-Only Projection) & Static Registry
 
-- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool ...
+- **One SQL Read Engine (`sql-view-server`):** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool ...
@@ -160,11 +177,15 @@
-- **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` default operational views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
+- **Three Call Sites, One SQL Engine:** Serves CLI `query`, `Surface` default operational views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected SQL `View` rows).
+- **External `ViewServer` Overlays (`contracts/views/<id>.ts`):** Portable descriptor hashed into `bundle_sha256` declaring `{ provider, view, params, row, taintPolicy, simMock }` (mirrors `resources/<id>.ts`; zero `-- @provider` SQL comments, zero live manifest IPC at `verify`). Exposed under `ExternalViews` in `contracts.d.ts` and strictly **banned** from `Cell.prefetch[]` to preserve turn determinism. Queries route through `query.route` with `{ scope_key, max_taint, min_commit_seq? }`: when `read_after_write: true`, the server waits until `high_water_commit_seq >= min_commit_seq` or returns `stale_snapshot: true`. Taint is aggregate (any contributing `untrusted` input marks the response `taint: untrusted`, or the server exposes a `clean_only` materialized index). Poison-quarantined rows stamp `degraded: true, quarantined_count`. `capcli-k`/`surface-server` **always** validates row schemas, runs `redact_secrets()` + `assert_no_vault_leak()`, enforces the `<= 500`-token L3 cage, and computes `result_sha256` + `@dyffr` `ViewSig` itself — provider-supplied hashes are never trusted.
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, ...
-- **Static Registry & Hash Lattice (Code-Derived Ontology):** ... `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`).
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** ... `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`, `contracts/views/*.ts`), strictly excluding `Instance` deployment configuration (`instance.json`).
 
 ---
 
 ## 2. Storage, Execution & Lifecycle
@@ -181,13 +202,13 @@
 | `io_outbox` | `(id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, leased_until, http_status, error_code, created_at, status [pending\|in_flight\|done\|ambiguous\|failed])` |
 | `blobs` | ... |
 | `applied_bundles` | ... |
 | `permits` | ... |
-| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
+| `journal` | `(seq, commit_seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, post_state_zst?, ctx_ts, state_epoch, schema_ver, taint, deleted_at, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` — `bundle_changed` frames record `{ from_sha, to_sha, direction, schema_hash }` |
 | `pending_applies` | ... |
-| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, active_bundle_sha TEXT, instance_config_json TEXT, mirror_epoch INTEGER, mirror_gen INTEGER)` — Immutable UUID `instance_id`, non-secret `Instance` config, active bundle/mirror pointers, and monotonic `write_seq` incremented on every Engine write txn. |
+| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, commit_seq INTEGER, active_bundle_sha TEXT, instance_config_json TEXT, mirror_epoch INTEGER, mirror_gen INTEGER)` — `write_seq` (`tx_seq`) bumps on every kernel write txn; **`commit_seq`** bumps strictly on `cells` mutate/delete and `bundle_changed` frames (used exclusively for `read_after_write` and changefeed cursors). |
 
 - **Journal Indexes (boot-time, `CREATE INDEX IF NOT EXISTS`):** `idx_journal_cell_ingest ON journal(cell_type, ingest_ts)`, `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)`, `idx_journal_permit_ingest ON journal(permit_id, ingest_ts)`, and `idx_journal_session_ingest ON journal(json_extract(audit_meta_json, '$.session_id'), ingest_ts)` — ...
+  - Plus `idx_journal_commit_seq ON journal(commit_seq)`.
-- **Substrate, Environment Pin & Sweep:** Schema v2 (`PRAGMA user_version`); ...
+- **Substrate, Environment Pin & Sweep:** Schema v3 (`PRAGMA user_version`); ...
@@ -238,7 +259,7 @@
 
-### 2.8 Engine `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
+### 2.8 `io-server` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
 
-*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Engine `Io` executes HTTP(S).)*
+*(Ejected from `capcli-k`: `capcli-k` commits `io_outbox` rows atomically and flushes `WalMirror` on `at_most_once` before lease release; `io-server` holds `vault.key`, pulls via `outbox.claim`, executes IP-pinned HTTP(S) + `assert_no_vault_leak()`, serves `POST /webhooks/<resource_id>` + `/metrics`, and settles replies via `outbox.complete`. `capcli-k` never decrypts provider API secrets.)*
 
@@ -251,6 +272,21 @@
 
+### 2.10 Uniform Capability IPC Bus & Changefeed (`capcli-k`)
+
+One framed JSON/CBOR RPC protocol serves both internal default servers (`__svc io|view|gov|surface`) and polyglot peers (`unix://` inside `0700` dir + `SO_PEERCRED` on POSIX; Named Pipe + owner DACL on Windows; in-process pipe under `profile: "embedded"`). Pull-only — zero push batching (`ext.batch`), zero daemon-hosted pure transforms, zero kernel-hosted ephemeral RAM state.
+
+| RPC | Right | Contract |
+|---|---|---|
+| `log.snapshot` | `view:journal` | Streams consistent `cells` snapshot pinned at `snapshot_commit_seq` (post-redaction; mandatory bootstrap for new/expired replicas). |
+| `log.tail` | `view:journal` | Pull cursor `{ after_seq, limit, outcomes?, cell_types?, meta_tags?, scope_keys?, mode: "state" \| "history" }` → `{ entries, high_water_commit_seq }` (`high_water_commit_seq` advances even when filters match 0 rows). Returns **`E_CURSOR_EXPIRED`** if `after_seq` predates retained hot journal (`max_journal_hot_days`). |
+| `outbox.claim` / `outbox.complete` | `outbox:claim:<res>` | Claims leased `io_outbox` rows (after `WalMirror` flush for `at_most_once`); posts sanitized closed `IoReply`. |
+| `bundle.swap` | `bundle:swap` | Atomic verified `bundle_sha256` pointer swap; appends `bundle_changed` frame to `log.tail` and quiesces external `ViewServer` reads during rebuild/rollback. |
+| `server.register` / `query.route` | `view:<provider>.<view>` | Registers socket peer health/lag/quarantine; brokers queries with `{ scope_key, max_taint, min_commit_seq? }` and post-filters/hashes output. |
+
+Stateless transforms (parsers/differs) live outside the daemon as pure pre-ingress tools; ephemeral presence lives in an optional standalone `presence-server` (RAM TTL, per-scope + global byte cap, always `taint: untrusted`, zero `capcli.db` writes).
+
 ---
 
 ## 3. Canonical Repository Layout & Workspaces
@@ -261,12 +297,15 @@
 └── packages/
     ├── protocol/                    # 0 deps: single static root contract package (wire, IPC, schema, cell, resource, scenario, system, SSOT constants & flags)
     ├── runtime/                     # protocol only: sole node:*/bun:* owner (fs/crypto/sqlite/socket/pipe/http/sandbox/process adapters)
-    ├── sdk/                         # protocol only: fluent cell() chain, static s.* (incl. s.ioReply), 5-interface Eden surface (CellMessages, CellStates, TopicMessages, IoOperations, Views) shadowed by contracts.d.ts, strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
-    ├── engine/                      # protocol+runtime: SQLite store/repos, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
-    ├── governance/                  # protocol+runtime+engine+typescript: compiler API (typecheck+AST), OpenAPI parser, SQL prover, determinism, bundler, apply matrix, snapshots, pending_applies repo
-    ├── surface/                     # protocol+runtime+engine+governance+sdk+@dyffr/{codec,contracts,merkle,viewsig}: TransportApp, surface_sync.db, default SQL views, projections, SKILL.md
+    ├── sdk/                         # protocol only: fluent cell() chain, static s.* (incl. s.ioReply, s.opaque, .meta), 6-interface Eden surface (+ ExternalViews) shadowed by contracts.d.ts, strict JCS, HMAC, stdin→stdout harness
+    ├── wire/                        # protocol only (~150 LOC): framed IPC client, log.snapshot/tail, atomic cursor.json, query dispatch, health (Rust sibling: capcli-wire)
+    ├── engine/                      # protocol+runtime: capcli-k kernel (store, permits, dispatch, cold Bun worker, blobs, lifecycle, WalMirror, log.snapshot/tail, IPC bus)
+    ├── io-server/                   # protocol+runtime+wire: vault.key owner, HTTP/SSRF egress, webhooks, /metrics, outbox claim/complete, assert_no_vault_leak
+    ├── sql-view-server/             # protocol+runtime+wire: dedicated { readonly: true } SQLite View pool (sole Cell.prefetch[] backend)
+    ├── governance/                  # protocol+runtime+engine+typescript: gov-server (signing key, compiler API, OpenAPI, SQL prover, verify, apply, pending_applies, bundle.swap)
+    ├── surface/                     # protocol+runtime+engine+governance+sdk+@dyffr/{codec,contracts,merkle,viewsig}: surface-server (TransportApp, surface_sync.db, default SQL views, SKILL.md <=500 tok, sdk/GUIDE.md)
     ├── client/                      # protocol+runtime+@dyffr/contracts: single argv/shell parser + help, RPC clients, MCP servers, formatters, output delivery
-    └── cli/                         # protocol+runtime+client+surface, zero @dyffr: thin capcli + capcli-remote binaries (bin/remote-bin/channel/argv)
+    └── cli/                         # protocol+runtime+client+surface+io-server+sql-view-server, zero @dyffr: multi-call capcli (__svc io|view|gov|surface) + capcli-remote
 ```
@@ -286,6 +325,7 @@
 │   └── fixtures/                # Unit + regression traces (golden: true markers)
 ├── resources/<resource_id>.ts       # [lazy] Typed resource() Io spec + pinned OpenAPI lock + optional inline fallback sim mocks
+├── contracts/views/<id>.ts          # [lazy] Portable external ViewServer descriptors (hashed in bundle_sha256; simMock; banned from prefetch[])
 ├── views/                           # [lazy overrides; defaults shipped by Surface/CLI]
 │   ├── subsequences.sql             # Default override (8 defaults ship in Surface: subsequences, inbox, dlq, quarantined, ambiguous, pending_applies, cell_state, turns)
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
@@ -337,10 +377,10 @@
 **Diagnostic Domains & Codes (Closed):**
 - `policy.*` (`E_PERMIT_INVALID`, `E_PERMIT_REVOKED`, `E_BUDGET_EXHAUSTED`, `E_SCOPE_DENIED`, `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_CONTRACT_VIOLATION`, `E_THRASH_COOLDOWN`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_STALE_FENCE`)
-(42 closed diagnostic codes total.)
+(44 closed diagnostic codes total — canonical table generated in `docs/package-graph.md`.)
 - `verify.*` (`E_VERIFY_COMPILE`, `E_VERIFY_AST`, `E_VERIFY_DETERMINISM`, `E_VERIFY_VIEW`, `E_VERIFY_SCENARIO`, `E_VERIFY_RESOURCE`, `E_VERIFY_SCOPE`)
-- `store.*` (`E_TXN_TIMEOUT`, `E_DISK_MARGIN`, `E_PREFETCH_OVERFLOW`, `E_QUEUE_FULL`, `E_SCHEMA_DRIFT`, `E_MIRROR_FENCED`, `E_MIRROR_IO`, `E_IDENTITY_MISMATCH`)
-- `worker.*` (`E_WORKER_CRASH`, `E_WORKER_TIMEOUT`, `E_EGRESS_OVERFLOW`, `E_SECRET_LEAK`)
+- `store.*` (`E_TXN_TIMEOUT`, `E_DISK_MARGIN`, `E_PREFETCH_OVERFLOW`, `E_QUEUE_FULL`, `E_SCHEMA_DRIFT`, `E_MIRROR_FENCED`, `E_MIRROR_IO`, `E_IDENTITY_MISMATCH`, `E_CURSOR_EXPIRED`)
+- `worker.*` (`E_WORKER_CRASH`, `E_WORKER_TIMEOUT`, `E_SANDBOX_UNAVAILABLE`, `E_EGRESS_OVERFLOW`, `E_SECRET_LEAK`, `E_LEASE_RECLAIMED`)
 - `io.*` (`E_IO_UPSTREAM`, `E_IO_SSRF`, `E_IO_RATE_LIMIT`, `E_IO_AMBIGUOUS`, `E_MISSING_SECRET`)
 - `surface.*` (`E_BANNED_FLAG`, `E_NEEDS_INPUT`), `apply.*` (`E_CAS_DRIFT`, `E_ENV_MISMATCH`, `E_APPROVAL_REQUIRED`, `E_WAIT_PARKED`; *v2:* `E_LOCK_CONFLICT`)
 
@@ -374,17 +414,17 @@
-### 4.4 Ten Verbs
+### 4.4 Twelve Verbs (`init`, `status`, `inspect`, `query`, `emit`, `verify`, `apply`, `permit`, `data`, `up`, `down`, `mcp`)
 
 | Verb | Behavior |
 |---|---|
 | **`init`** | ... |
-| **`status`** | ... reporting per-cell `schema_ver`, `summary?`, row count, quarantined/dlq counts, per-cell `can_invoke N/M`, and per-resource `ambiguous` count (`last_error` is v2). ... |
+| **`status`** | ... reporting per-cell `schema_ver`, `summary?`, row count, quarantined/dlq counts, per-cell `can_invoke N/M`, per-resource `ambiguous` count (`last_error` is v2), and per-server `{ status, lag_commit_seq, quarantined, degraded }`. ... |
 | **`inspect <target>`** | ... |
-| **`query <view> [json]`** | Validates params ... |
+| **`query <view\|provider.view> [json]`** | Validates params ... SQL views hit `sql-view-server`; `<provider>.<view>` routes through `query.route` (waits on `min_commit_seq` when `read_after_write: true`; flags `stale_snapshot`, `degraded`, and aggregate `taint`; surface re-hashes rows for `result_sha256` / `@dyffr` `ViewSig`). ... |
 | **`emit <target> <json\|@file>`** | ... |
 | **`verify [<cell>]`** | ... |
 | **`apply [<sha\|bundle_dir>]`** | ... |
 | **`permit`** | ... |
-| **`data`** | ... `repair <cell[:partition_key]> [--drop-poison]`, ... |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--mirror <uri>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener ... |
+| **`data`** | ... `repair <cell[:partition_key]\|provider> [--drop-poison]` (for `provider`, triggers rebuild or quarantine inspect/replay; `quarantine.ndjson` survives rebuild), ... |
+| **`up` / `down` / `mcp`** | `up [--env <dev\|sim\|prod>] [--mirror <uri>] [--webhook-addr <addr>] [--rpc-addr <addr>]` supervises `capcli-k` + default multi-call servers (`__svc io\|view\|gov\|surface`) + configured `instance.json` `servers[]` per `profile: embedded \| isolated` ... |
 
@@ -403,9 +443,10 @@
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
-`SKILL.md` ships as a static ≤ 30-line bootstrap card (the 2 invariants + 10-line `@dyffr` wire legend `@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `!big` + verbatim token rule for `--since`/`--if-state`), because every `stdout` emits its own contextual `> next:` / `! err=` remedy:
+`SKILL.md` ships as a constant-size **`<= 500`-token** bootstrap card (`surface_golden`-enforced regardless of Cell count — zero entity/diagnostic table dumps): 4 mental-model laws, turn-1 orient (`status --caps`, `inspect <cell>`, `help <verb>`), standard loop, compact `@dyffr` wire legend, 5 exit-code reflexes, hard bans, and on-demand pointers (1 line pointing authors to `.capcli/worktree/sdk/GUIDE.md`). Version-locked `sdk/GUIDE.md` (~95 lines) + CI-verified `sdk/examples/minimal.cell.ts` (~60 lines) ship inside `packages/surface/assets/sdk/`.
 1. **Anchor & Blueprint:** Check `status --caps` (map, `can_invoke_now`), drill `inspect <cell>` (handles, transitions, fixtures), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
 2. **Verify & Guard:** Follow `stdout` `> next:` / `! err=` remedies (`verify --fast`, `verify`, `apply`, `--if-state <token>`). Halt cleanly on `exit 6` (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`).
 
 ---
 
@@ -421,7 +462,7 @@
 
-Stages (**9 canonical `VerifyStageName` values**): `ast_purity`, `compile`, `determinism`, `resources` (validates `op.simMock` against `op.res`), `view_proof`, `view_isolation`, `snapshot`, `scenarios` (`await t.drain()` async harness), `surface_golden` (checks `SKILL.md` drift, banned flags, and JSON envelope cage). `prefetch[]` must reference workspace `views/*.sql` (checked in `checkRefReachabilityCore`). (`verify --fast` runs `ast_purity`/`compile` + `view_proof` SQL lexer only.)
+Stages (**9 canonical `VerifyStageName` values**): `ast_purity`, `compile`, `determinism`, `resources` (validates `op.simMock` against `op.res`, plus `contracts/views/*.ts` offline schemas/`simMock`/no `@secret` without spawning server binaries), `view_proof`, `view_isolation`, `snapshot`, `scenarios` (`await t.drain()` async harness), `surface_golden` (checks `SKILL.md <= 500` tokens + drift, `sdk/examples/minimal.cell.ts` verify pass, banned flags, and JSON envelope cage). `prefetch[]` must reference workspace `views/*.sql` only — never `ExternalViews` (checked in `checkRefReachabilityCore`). (`verify --fast` runs `ast_purity`/`compile` + `view_proof` SQL lexer only.)
 
@@ -445,7 +486,7 @@
 | `golden_edit` *(incl. golden retire)* | auto | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** ... commits upgraded rows + `applied_bundles` + `runtime_meta.active_bundle_sha` atomically inside `< 50 ms` `BEGIN IMMEDIATE`, ...
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** ... `gov-server` commits upgraded rows + `applied_bundles` + `runtime_meta.active_bundle_sha` via **`bundle.swap`** IPC atomically inside `< 50 ms` `BEGIN IMMEDIATE`, appends `bundle_changed { from_sha, to_sha, direction, schema_hash }` to `log.tail`, quiesces external `ViewServer` reads during rebuild/upgrade, ...
 
@@ -475,7 +516,7 @@
 | Code / Schema ceilings | ... |
 | Thrash cutoff | **5** identical denials. |
-| Token cage | 200 / 150 / 500 (`ceil(utf8_bytes / 4)`) / 16 KB. |
+| Token cage | L1 `200` / L2 `150` / L3 `500` / `SKILL.md` `500` (`ceil(utf8_bytes / 4)`) / JSON `16 KB`. |
 
 ---
 
@@ -483,10 +524,10 @@
 ### Day-1 (`v1` Cohesive Core)
-- Single-writer `bun:sqlite` Engine (`<state>/private/capcli.db` POSIX `0700` via `CAPCLI_STATE_DIR`, ... ) built across 9 workspace packages (protocol/contracts Node+Bun, rest Bun-only) with fat `capcli` + thin `capcli-remote` bins.
+- Single-writer `bun:sqlite` microkernel `capcli-k` (schema v3: `commit_seq` + `tx_seq`, `log.snapshot`/`log.tail`, `outbox.*`, `bundle.swap`, `query.route`) with multi-call default servers (`io-server`, `sql-view-server`, `gov-server`, `surface-server`) and polyglot `capcli-wire` peers speaking one uniform capability IPC (`embedded` default; `isolated` UID/sandbox for `prod`). Multi-call `capcli` + thin `capcli-remote` bins.
 - TypeScript-only cold pre-bundled `.js` Bun worker ...
-- Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) ...
-- Unified `Permit` ...
-- Unified `Io` HTTP(S) driver ...
-- Unified `View` engine ...
-- 12-verb `capcli` CLI + MCP ...
+- Zero-dep fluent `cell()` + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `s.opaque`, `.index`, `.doc`, `.meta`) + 6-interface `contracts.d.ts` (`ExternalViews` separated from SQL `Views`) ...
+- Unified `Permit` (`view:journal`, `view:<provider>.<view>`, `outbox:claim:<res>`, `bundle:swap`) ...
+- Ejected `io-server` (sole `vault.key` owner) + `sql-view-server` (sole `prefetch[]` source) + portable `contracts/views/*.ts` read overlays ...
+- 12-verb `capcli` CLI + MCP (`SKILL.md <= 500` tokens, shipped `sdk/GUIDE.md` + CI-verified `examples/minimal.cell.ts`).
 
@@ -512,6 +553,13 @@
 | Term | Definition |
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
+| `capcli-wire` | Minimal (~150 LOC) TS/Rust framing client implementing the uniform IPC protocol (`log.snapshot`/`tail`, atomic `cursor.json`, `query`, `health`); precedes any high-level extension SDK. |
+| `commit_seq` | Monotonic sequence in `runtime_meta` incremented strictly on `cells` mutate/delete and `bundle_changed` frames (distinct from `write_seq` / `tx_seq`). |
+| `ExternalView` | Portable descriptor in `contracts/views/<id>.ts` (hashed in `bundle_sha256`, exposed in `ExternalViews`, banned from `Cell.prefetch[]`). |
+| `profile` | Instance isolation tier (`embedded`: single process group, hygiene only; `isolated`: separate UIDs/OS sandbox, `bin_sha256`, split key ownership). |
+| `s.opaque()` | Bounded JCS schema field for data-defined dynamic objects; banned from SQL projection and `view_fence`. |
+| `ViewServer` | Userspace peer serving `ExternalView` queries via `query.route` from `log.snapshot` + `log.tail`; never trusted for hashes, redaction, or paging. |
+| `tx_seq` | Alias for `runtime_meta.write_seq` — incremented on every kernel write txn (signals, outbox, permits, blobs, cells). |
```

Say **"next"** for **Part 2/3** (`docs/capcli.project-structure.md`).



### Part 2/3 — `docs/capcli.project-structure.md`

```diff
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -18,15 +18,18 @@
 │   ├── package-graph.md           # GENERATED packages/deps/file counts/DiagnosticCode table (scripts/gate/package-graph.ts)
 │   └── examples/escrow.md         # Escrow example-application rules (not platform law)
-├── packages/                      # 8 workspaces (DAG/build order: protocol -> runtime -> sdk -> engine -> governance -> surface -> client -> cli)
+├── packages/                      # 11 workspaces (zero Rust/native deps; DAG: protocol -> runtime -> sdk -> wire -> engine -> io-server -> sql-view-server -> governance -> surface -> client -> cli)
 │   ├── protocol/                  # @capcli/protocol (0 deps, pure; Node >=18 + Bun >=1.2.15)
 │   ├── runtime/                   # @capcli/runtime (protocol only; sole node:*/bun:* owner)
-│   ├── sdk/                       # @capcli/sdk (protocol only; Eden contracts interfaces + cell DSL)
-│   ├── engine/                    # @capcli/engine (protocol+runtime)
-│   ├── governance/                # @capcli/governance (protocol+runtime+engine+typescript; assets/ts-lib shipped)
-│   ├── surface/                   # @capcli/surface (protocol+runtime+engine+governance+sdk+@dyffr/*; assets/{protocol,sdk} shipped)
+│   ├── sdk/                       # @capcli/sdk (protocol only; 6-interface Eden contracts + cell DSL + s.opaque/.meta)
+│   ├── wire/                      # @capcli/wire (protocol only, ~150 LOC; IPC framing + log.snapshot/tail + atomic cursor + query/health; Node >=18 + Bun >=1.2.15)
+│   ├── engine/                    # @capcli/engine (protocol+runtime; capcli-k kernel only — zero IO/HTTP/vault/SQL-view pool)
+│   ├── io-server/                 # @capcli/io-server (protocol+runtime+wire; sole vault.key owner, HTTP/SSRF, webhooks, /metrics)
+│   ├── sql-view-server/           # @capcli/sql-view-server (protocol+runtime+wire; RO SQLite View pool, sole Cell.prefetch[] backend)
+│   ├── governance/                # @capcli/governance (protocol+runtime+engine+typescript; gov-server, signing key, assets/ts-lib shipped)
+│   ├── surface/                   # @capcli/surface (protocol+runtime+engine+governance+sdk+@dyffr/*; surface-server, assets/{protocol,sdk} shipped)
 │   ├── client/                    # @capcli/client (protocol+runtime+@dyffr/contracts; parser/RPC/MCP/formatters)
-│   └── cli/                       # @capcli/cli (protocol+runtime+client+surface, zero @dyffr; thin bins)
+│   └── cli/                       # @capcli/cli (protocol+runtime+client+surface+io-server+sql-view-server, zero @dyffr; multi-call bins)
 ├── scripts/
@@ -66,18 +69,21 @@
 | `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files); Node `>=18` + Bun `>=1.2.15` |
-| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Owns the five Eden augmentation interfaces (`contracts.types.ts`); zero external npm deps; `tsconfig.worker.json` compiles the worker entry with `types: []` |
+| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Owns the six Eden augmentation interfaces (`contracts.types.ts`, incl. `ExternalViews`); zero external npm deps; `tsconfig.worker.json` compiles the worker entry with `types: []` |
 | `packages/runtime` | `@capcli/runtime` | `@capcli/protocol` | Bun only; **sole `node:*`/`bun:*` owner** — only `src/*.adapter.ts` may import builtins, `bun:sqlite` only in `sqlite.adapter.ts` |
+| `packages/wire` | `@capcli/wire` | `@capcli/protocol` | Zero external deps; Node `>=18` + Bun `>=1.2.15` (sibling Rust crate `capcli-wire` lives outside `packages/*`) |
 | `packages/client` | `@capcli/client` | `@capcli/protocol`, `@capcli/runtime`, `@dyffr/contracts` | Bun only; no engine/governance/surface/sdk/typescript/`bun:sqlite` |
 | `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/runtime` | Zero direct `node:*`/`bun:*`; all I/O via `@capcli/runtime` adapters; Bun only |
+| `packages/io-server` | `@capcli/io-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Sole `vault.key` owner; HTTP/SSRF/webhooks via `@capcli/runtime` only; zero `capcli.db` write handle; Bun only |
+| `packages/sql-view-server` | `@capcli/sql-view-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Opens `capcli.db` `{ readonly: true }` only via `@capcli/runtime`; Bun only |
 | `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine` | `typescript@5.9.3` exact-pinned + `assets/ts-lib/` (sha256 manifest); zero direct `node:*`; Bun only |
 | `packages/surface` | `@capcli/surface` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk`, `@dyffr/{codec,contracts,merkle,viewsig}` | The `@dyffr` sync edge; zero direct `node:*`/`bun:sqlite`; Bun only |
-| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/client`, `@capcli/surface` | Zero `@dyffr`, zero `node:*`/`bun:*`; thin `bin.wire.ts`/`remote-bin.wire.ts`/`channel.wire.ts`/`argv.adapter.ts`; Bun only |
+| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/client`, `@capcli/surface`, `@capcli/io-server`, `@capcli/sql-view-server` | Zero `@dyffr`, zero `node:*`/`bun:*`; multi-call `capcli` (`__svc io\|view\|gov\|surface`) + thin `capcli-remote`; Bun only |
 
 All packages: ...
 
 ### Hard Dependency & API Bans (Enforced by `scripts/gate/`)
 
-1. **Zero `dyffr` leakage into core layers:** `protocol`, `runtime`, `sdk`, `engine`, `governance` fail gate on any `dyffr` identifier/string in `src/` (not just imports), plus `cbor*`/`blake3*` dependencies; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`. Only `surface` + `client` may touch `@dyffr/*`; `cli` holds zero `@dyffr`.
+1. **Zero `dyffr` leakage into core layers:** `protocol`, `runtime`, `sdk`, `wire`, `engine`, `io-server`, `sql-view-server`, `governance` fail gate on any `dyffr` identifier/string in `src/` (not just imports), plus `cbor*`/`blake3*` dependencies; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`. Only `surface` + `client` may touch `@dyffr/*`; `cli` holds zero `@dyffr`.
 
@@ -160,11 +166,12 @@
 │   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
 │   ├── system.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, ChangeClass, RiskCard, RegistryJson, OutputMode
-│   └── constants.wire.ts        # Frozen SSOT constants (DIAGNOSTIC_CODES, EXIT_CODES, FROZEN_LIMITS, UNIVERSAL_FLAGS, BANNED_FLAGS, TOKEN_CAGE)
+│   ├── ipc.types.ts             # Uniform capability IPC frames (log.snapshot/tail, outbox.claim/complete, bundle.swap, server.register, query.route, E_CURSOR_EXPIRED)
+│   └── constants.wire.ts        # Frozen SSOT constants (44 DIAGNOSTIC_CODES incl. E_CURSOR_EXPIRED, EXIT_CODES, FROZEN_LIMITS, UNIVERSAL_FLAGS, BANNED_FLAGS, TOKEN_CAGE incl. SKILL_MD=500)
 └── test/
     └── protocol.test.ts
 ```
 
 ### 5.2 `packages/runtime` (`@capcli/runtime`)
 
-Depends on `@capcli/protocol` only. Sole owner of `node:*`/`bun:*`: `fs.adapter.ts` (atomic writes with mandatory `open(..., mode)`, confined I/O, `walkDir`), `crypto.adapter.ts`, `compress.adapter.ts`, `sqlite.adapter.ts` (sole `bun:sqlite`), `http-client.adapter.ts` (DNS + IP-pinned egress), `http-server.adapter.ts` + `http-server.wire.ts`, `socket.adapter.ts` (kernel `peerUid(): number | null`), `sandbox.adapter.ts`, `path.adapter.ts`, `module-loader.adapter.ts` (sole `node:module`/`node:url`), `process.adapter.ts`, `env.adapter.ts`, `stream.adapter.ts`, `terminal.adapter.ts`, `tls.adapter.ts`, plus `manifest-anchor.wire.ts`, `archive.wire.ts`, `blob-source.wire.ts`, `worktree.wire.ts`. Zero raw builtin re-exports; zero `adapter -> core`/`adapter -> adapter` imports.
+Depends on `@capcli/protocol` only. Sole owner of `node:*`/`bun:*`: `fs.adapter.ts` (atomic writes with mandatory `open(..., mode)`, confined I/O, `walkDir`), `crypto.adapter.ts`, `compress.adapter.ts`, `sqlite.adapter.ts` (sole `bun:sqlite`), `http-client.adapter.ts` (DNS + IP-pinned egress), `http-server.adapter.ts` + `http-server.wire.ts`, `socket.adapter.ts` (`unix://` `0700` dir + `SO_PEERCRED` on POSIX; Named Pipe + owner DACL on Windows), `sandbox.adapter.ts` (`bwrap`/`sandbox-exec`/restricted token + `rlimit`/Job Object hooks), `path.adapter.ts`, `module-loader.adapter.ts` (sole `node:module`/`node:url`), `process.adapter.ts`, `env.adapter.ts`, `stream.adapter.ts`, `terminal.adapter.ts`, `tls.adapter.ts`, plus `manifest-anchor.wire.ts`, `archive.wire.ts`, `blob-source.wire.ts`, `worktree.wire.ts`. Zero raw builtin re-exports; zero `adapter -> core`/`adapter -> adapter` imports.
 
 ### 5.3 `packages/sdk` (`@capcli/sdk`)
 
-Depends on `@capcli/protocol` only (zero external npm dependencies). Owns the five Eden augmentation interfaces in `contracts.types.ts` (shadowed by generated `contracts.d.ts`). ...
+Depends on `@capcli/protocol` only (zero external npm dependencies). Owns the six Eden augmentation interfaces in `contracts.types.ts` (+ `ExternalViews`, shadowed by generated `contracts.d.ts`). ...
@@ -181,7 +188,7 @@
 │   ├── stdio.adapter.ts         # [console-allowed] Cold stdin->stdout JCS JSON I/O leaf (stderr logs)
-│   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, modifiers)
+│   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, s.opaque, .meta(k, v), modifiers)
 │   ├── cell.core.ts             # Immutable `cell()` builder, ...
@@ -194,35 +201,60 @@
-### 5.4 `packages/engine` (`@capcli/engine`)
+### 5.4 `packages/wire` (`@capcli/wire`)
+
+Depends on `@capcli/protocol` only (~150 LOC, zero external deps; Node `>=18` + Bun `>=1.2.15`; sibling Rust crate `capcli-wire` lives outside `packages/*`).
+
+```text
+packages/wire/
+├── package.json
+├── src/
+│   ├── index.ts                 # Pure export barrel
+│   ├── frame.core.ts            # Length-prefixed JSON/CBOR frame codec + CAPCLI_CHAN_TOKEN constant-time check
+│   ├── cursor.core.ts           # Atomic cursor (tmp -> fsync -> rename) + quarantine.ndjson record helpers
+│   └── client.wire.ts           # log.snapshot/log.tail pull loop, E_CURSOR_EXPIRED hook, server.register, query/health dispatch
+└── test/
+    └── wire.test.ts
+```
+
+### 5.5 `packages/engine` (`@capcli/engine` — `capcli-k` Kernel)
 
-Depends on `@capcli/protocol` and `@capcli/runtime`. Owns `capcli.db` and neutral SQLite repos (`*.repo.ts`), dispatcher/worker execution, vault (`vault.wire.ts`: AES-256-GCM backend, key rotation), closed JSON Schema validation, `Permit` verification, `View` RO pool, `Io` HTTP driver (egress via `runtime/http-client.adapter.ts`), webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Worker sandbox (`bwrap`/`sandbox-exec`, `E_SANDBOX_UNAVAILABLE`) lives in `runtime/sandbox.adapter.ts`; bundle signing/trust lives in `governance`. `topology_mode: "sharded"` is unimplemented and fails loudly at store boot; only `"standalone"` runs. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.
+Depends on `@capcli/protocol` and `@capcli/runtime`. Owns `capcli.db` (schema v3: `write_seq`/`tx_seq` + `commit_seq`, enriched `journal` + `post_state_zst` + `idx_journal_commit_seq`), `Permit` verification, dispatcher/worker execution, `io_outbox` table + `at_most_once` `WalMirror` pre-lease flush, closed JSON Schema validation, privacy core, SQLite `blobs`, lifecycle/GC, `WalMirror`, pull-only `log.snapshot`/`log.tail`, and the uniform IPC broker (`bus.wire.ts`). Holds **zero** `vault.key`, **zero** HTTP/TLS egress, **zero** webhook listener, **zero** RO SQL view pool, **zero** UX copy, **zero** build tooling, **zero** `pending_applies` policy logic, and **zero** `@dyffr` read-sync state. `topology_mode: "sharded"` fails loudly at boot; only `"standalone"` runs.
 
 ```text
 packages/engine/
 ├── package.json
 ├── src/
 │   ├── index.ts
 │   ├── store.types.ts           # Table rows: cells, signals, io_outbox, blobs, blob_refs, applied_bundles, permits, journal, runtime_meta, pending_applies
-│   ├── driver.types.ts          # ViewDefinition, ViewEnvelope, IoExecutionResult, WebhookEvent, MirrorHead
+│   ├── driver.types.ts          # MirrorHead, OutboxLease, ChangefeedEntry, ServerRegistration
 │   ├── errors.core.ts           # Typed EngineError subclasses using @capcli/protocol diagnostic/exit SSOT
 │   ├── json-schema.core.ts      # Zero-codegen JSON Schema evaluator over closed SchemaNode & JcsValue (`unknown` boundary param allowed)
 │   ├── permit.core.ts           # Wildcard rights matcher (`emit:`, `view:`, `io:`, `approve:`), scope narrowing, taint propagation, budget math
 │   ├── fence.core.ts            # `expected_epoch` & `view_fence` window containment + `@fence-cols` validator
 │   ├── privacy.core.ts          # `assertNoVaultLeak`, `redactSecrets`, `synthesizePii` pure transforms
-│   ├── view.core.ts             # `:scope_key` param binding, `limit + 1` keyset cursor pagination, pi_sync result_sha256
-│   ├── io.core.ts               # `:param` path binding, SSRF IP/RFC1918/link-local guard, rate/quota math, 429 Retry-After backoff
-│   ├── webhook.core.ts          # Signature payload canonicalization (`hmac_sha256`, `stripe_v1`, `rfc_standard`, `ed25519`) + JSONPath extraction
 │   ├── mirror.core.ts           # S3 object key layout (`head.json`, `base_<gen>.db.zst`, `wal_<gen>/<seq>.chunk`) & canonical SigV4 strings
-│   ├── store.wire.ts            # `bun:sqlite` WAL store, PRAGMA drift check, 50ms BEGIN IMMEDIATE txn wrapper, table repos, partial idx_cell_* reconciler; boot-time `CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)` and `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)` (idempotent DDL, no schema-version bump)
-│   ├── permit.wire.ts           # SHA-256 `token_hash` auth, `SO_PEERCRED` check, grant/revoke/inspect, Vault resolution from env/secret mounts/host store
-│   ├── view.wire.ts             # Dedicated `{ readonly: true }` SQLite pool execution + `prefetch[]` runner
+│   ├── store.wire.ts            # `bun:sqlite` WAL store (schema v3), `tx_seq` + `commit_seq`, 50ms BEGIN IMMEDIATE wrapper, table repos, partial idx_cell_* reconciler, boot-time journal indexes incl. `idx_journal_commit_seq`
+│   ├── permit.wire.ts           # SHA-256 `token_hash` auth, `SO_PEERCRED`/pipe check, grant/revoke/inspect (zero Vault decryption)
 │   ├── worker.wire.ts           # Cold `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js` spawner, SIGKILL timeout, 5 MB egress cap
 │   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, RETURNING * priority claim + aging, partition locks, 5-Effect commit + journal, crash sweep, `simulateTurn` export
-│   ├── io.wire.ts               # Hardened `fetch` (`redirect: "manual"`), `at_most_once` pre-persist + mirror flush, `reconcile-io`, leak quarantine/panic
-│   ├── webhook.wire.ts          # `Bun.serve` webhook ingress (400/202/401/413/429) + `/metrics` Prometheus exporter
+│   ├── log.wire.ts              # Pull-only `log.snapshot` + `log.tail` (`high_water_commit_seq`, `E_CURSOR_EXPIRED`, `bundle_changed` frames, post-redaction rows)
+│   ├── bus.wire.ts              # Uniform capability IPC broker (`outbox.claim/complete`, `bundle.swap`, `server.register`, `query.route`, server supervision)
 │   ├── blobs.wire.ts            # SQLite `blobs` + `blob_refs` put/get, MIME/10MB whitelist, `strict_blob_isolation`
 │   ├── lifecycle.wire.ts        # Single GC/archive owner: tombstones, ephemeral TTL, blob refcounts, DLQ/queue sweep, journal tiering, VACUUM INTO snapshots/restore
 │   └── mirror.wire.ts           # Native HTTPS `WalMirror` (`If-Match` head.json CAS, 5s heartbeat, 412 fencing, cold `up` takeover pull)
 └── test/
     ├── store-dispatch.test.ts
     ├── fence-permit.test.ts
-    ├── view-blobs.test.ts
-    ├── io-webhook.test.ts
+    ├── blobs-log-bus.test.ts
     ├── privacy-lifecycle.test.ts
     └── mirror.test.ts
 ```
 
-### 5.5 `packages/governance` (`@capcli/governance`)
+### 5.6 `packages/io-server` (`@capcli/io-server`) & `packages/sql-view-server` (`@capcli/sql-view-server`)
+
+Extracted peers speaking `@capcli/wire` (`capcli __svc io` / `capcli __svc view` inside the multi-call binary):
+
+- **`packages/io-server`:** `io.core.ts`, `io.wire.ts`, `webhook.core.ts`, `webhook.wire.ts`, `vault.wire.ts` — sole `vault.key` owner (AES-256-GCM + rotation), IP-pinned HTTP(S) egress, `429 Retry-After`, `POST /webhooks/<resource_id>`, `/metrics`, `outbox.claim`/`outbox.complete`, `assertNoVaultLeak()` pre-reply gate.
+- **`packages/sql-view-server`:** `view.core.ts`, `view.wire.ts` — dedicated `{ readonly: true }` SQLite connection pool, `:scope_key` binding, `limit + 1` keyset pagination, `pi_sync` `result_sha256`, sole `Cell.prefetch[]` provider.
+
+### 5.7 `packages/governance` (`@capcli/governance` — `gov-server`)
 
@@ -239,14 +271,14 @@
-│   ├── contracts.core.ts        # `registry.json` ontology & `contracts.d.ts` emitter, `@ref` reachability, >=0.85 similarity check
+│   ├── contracts.core.ts        # `registry.json` ontology (incl. `.meta`) & `contracts.d.ts` emitter (`Views` vs `ExternalViews`), `@ref` reachability, >=0.85 similarity check
 │   ├── openapi.core.ts          # OpenAPI 3.0/3.1 JSON validator/dereferencer (rejects Swagger 2.0, XML, `x-*`, `allOf`/`discriminator`; `<= 20` ops)
 │   ├── diff.core.ts             # Bundle diff, `golden: true` lock, `change_class x env` gate matrix, Semantic Risk Card, thrash penalty math
 │   ├── ts-host.wire.ts          # Loads `assets/ts-lib/` (disk or `$bunfs`), runs `tsc` program against candidate `contracts.d.ts`
 │   ├── bundle.wire.ts           # Path-normalized POSIX `0700` staging, `Bun.build` pre-bundling (`<= 65536` bytes/Cell `.js`), deterministic `bundle_sha256`
-│   ├── verify.wire.ts           # 9-stage runner (`ast_purity` … `surface_golden`): ...
+│   ├── verify.wire.ts           # 9-stage runner (`ast_purity` … `surface_golden`): validates `contracts/views/*.ts` offline (zero server spawning), bans `ExternalViews` from `prefetch[]`, bans SQL extraction on `s.opaque()`, runs `sdk/examples/minimal.cell.ts`
 │   ├── openapi.wire.ts          # Explicit HTTPS/file OpenAPI fetcher + SSRF guard for `init resource`
-│   ├── apply.wire.ts            # `pending_applies` SQLite repo (no `write_seq` bump), `--stage`, `--approve`/`--reject`, snapshot, out-of-lock upcasters, <50ms swap
+│   ├── apply.wire.ts            # `pending_applies` SQLite repo (no `write_seq` bump), `--stage`, `--approve`/`--reject`, snapshot, out-of-lock upcasters, commits cutover via `bundle.swap` IPC (`bundle_changed` frame + provider quiesce)
 │   └── thrash.wire.ts           # Tracks `(permit_id, target, error_code)` denials, deducts penalty budget, sets `permits.paused_until`
@@ -267,10 +299,10 @@
-│   ├── skill.core.ts            # `<= 30`-line `SKILL.md` generator & drift detector
+│   ├── skill.core.ts            # Constant-size `<= 500`-token `SKILL.md` generator & drift detector (zero entity/diagnostic table dumps)
 │   ├── sync-cache.wire.ts       # `<state>/private/surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `O(1)` `read_epoch` skip, `active_bundle_sha`-only baseline invalidation, scoped View re-evaluation + divergence delta on `--if-state`
 │   ├── transport.wire.ts        # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to the client transport CLI, sync flag enforcement, `status --caps`/`--turns` `@dyffr` routing, and `--wait --if-state` post-emit delta
-│   ├── surface-verify.wire.ts   # `surface_golden` Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness ...)
-│   └── verbs.wire.ts            # transport verb handlers ...
+│   ├── surface-verify.wire.ts   # `surface_golden` Surface conformance check (`SKILL.md <= 500` tokens + drift, CI-verified `sdk/examples/minimal.cell.ts`, token cage, banned flags, registry-projection completeness ...)
+│   └── verbs.wire.ts            # transport verb handlers (incl. `query <provider>.<view>` via `query.route` + surface-owned `result_sha256`/aggregate `taint`/`degraded`, `status --caps` server lag/quarantine, `data repair <provider>`) + `up`/`down` supervisor (`embedded` | `isolated`)
@@ -305,9 +337,10 @@
 ```text
 scripts/build-packages.ts
   1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
-       packages/protocol -> packages/runtime -> packages/sdk -> packages/engine -> packages/governance -> packages/surface -> packages/client -> packages/cli
+       packages/protocol -> packages/runtime -> packages/sdk -> packages/wire -> packages/engine -> packages/io-server -> packages/sql-view-server -> packages/governance -> packages/surface -> packages/client -> packages/cli
   2. Emit shipped assets:
        packages/{protocol,sdk}/src/**/*                 -> packages/surface/assets/{protocol,sdk}/
+       packages/surface/assets-src/sdk/{GUIDE.md,examples/minimal.cell.ts} -> packages/surface/assets/sdk/
        node_modules/typescript/lib/lib.*.d.ts           -> packages/governance/assets/ts-lib/ (+ sha256 manifest.json)
   3. `bun build packages/cli/src/index.ts --compile --outfile dist/capcli`
 ```
@@ -329,7 +362,7 @@
 ├── system.manifest                    # Portable limits, capcli_version pin, blob MIME/size rules
 ├── tsconfig.json                      # Generated (`exactOptionalPropertyTypes: true`), resolves worktree -> public/sdk
-├── SKILL.md                           # Generated <=30-line bootstrap card (verified by `surface_golden`)
+├── SKILL.md                           # Generated <=500-token bootstrap card (verified by `surface_golden`)
 ├── lib/*.ts                           # [lazy] Pure shared helpers (`<= 300` LOC/file, `<= 1,500` total LOC)
 ├── cells/<id>.ts | cells/<id>/        # [lazy] Single-file or flat Cell (`index.ts`, `src/`, `fixtures/`; never nested)
 ├── resources/<id>.ts                  # [lazy] Typed `resource()` Io spec + OpenAPI lock + sim mocks
+├── contracts/views/<id>.ts            # [lazy] Portable ExternalView descriptor (hashed in bundle_sha256; simMock; banned from prefetch[])
 ├── views/*.sql                        # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`); default `subsequences` ships from Surface — discovery flows through `status --caps` and `inspect <cell>`, not default views
 ├── scenarios/*.ts                     # [lazy] Deterministic E2E tests (`advanceClockMs`, `mockIo`, `injectWebhook`)
 └── .capcli/                           # .gitignore'd; relocatable via CAPCLI_STATE_DIR
     ├── private/                       # POSIX 0700 capcli:capcli (UNREADABLE by agent UID)
-    │   ├── instance.json              # Deployment-local env, endpoints, sim mode, workers, mirror_sync
-    │   ├── capcli.db                  # Single SQLite WAL DB (state + blobs + applied_bundles + permits + journal + pending_applies)
+    │   ├── instance.json              # Deployment-local env, profile (`embedded`\|`isolated`), servers[] (`bin_sha256`, `read_after_write`), endpoints, sim mode, workers, mirror_sync
+    │   ├── capcli.db                  # Single SQLite WAL DB (schema v3; owned solely by capcli-k)
     │   ├── surface_sync.db            # Daemon Surface `@dyffr` baseline + scope cache
-    │   ├── keys/                      # root.key, agent.key, dyffr_hmac.key
+    │   ├── keys/                      # Split ownership in `isolated`: capcli-k (root.key), io-server (vault.key), gov-server (bundle-signing.key), surface-server (dyffr_hmac.key)
+    │   ├── servers/<id>/              # Per-server 0700 dir (socket/pipe, cursor.json, persistent quarantine.ndjson)
     │   ├── snapshots/                 # Pre-apply VACUUM INTO `snap_apply_<ts>_<sha>.db`
     │   └── archive/                   # Cold sealed journal `journal_<from>_<to>.sqlite.zst`
     ├── public/                        # 0755 capcli:capcli (RO to agent UID; `capcli.sock` 0666)
     │   ├── bundles/<bundle_sha256>/   # Ephemeral hydrated cache (`registry.json`, pre-bundled `cells/*.js`, `contracts.d.ts`)
     │   ├── protocol/                  # Materialized `@capcli/protocol` sources
-    │   ├── sdk/                       # Materialized `@capcli/sdk` sources + promoted `contracts.d.ts`
+    │   ├── sdk/                       # Materialized `@capcli/sdk` sources + GUIDE.md + examples/minimal.cell.ts + promoted `contracts.d.ts`
     │   └── capcli.sock                # Local `unix://` RPC socket
-    └── worktree/                      # Agent-local slice state (`protocol/`, `sdk/`, local `contracts.d.ts`)
+    └── worktree/                      # Agent-local slice state (`protocol/`, `sdk/` incl. GUIDE.md + minimal.cell.ts, local `contracts.d.ts`)
```

Say **"next"** for **Part 3/3** (`docs/capcli.demo.md` + `docs/package-graph.md` note).

### Part 3/3 — `docs/capcli.demo.md` + `docs/package-graph.md` Note

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -1,7 +1,7 @@
 # `capcli` — Complete End-to-End Reference Demo (`v1.0`)
 
 Single-node Escrow Settlement System built on `capcli` (`Bun` + `bun:sqlite` + pure TypeScript fluent SDK).  
-Full-coverage reference covering all 5 primitives, all 5 effects, all Cell modes/formats, upcasters, priority views, `Io`/webhooks, blobs, failure/recovery paths, all 10 CLI verbs, MCP, and all 5 exit codes (`0, 1, 4, 5, 6`) under `docs/capcli.architecture.md`.
+Full-coverage reference covering all 5 primitives, all 5 effects, all Cell modes/formats, upcasters, priority views, `Io`/webhooks, blobs, failure/recovery paths, all 12 CLI verbs, MCP, and all 5 exit codes (`0, 1, 4, 5, 6`) under `docs/capcli.architecture.md`.
 
 ---
 
@@ -11,7 +11,7 @@
 escrow-system/
 ├── .capcli-root
 ├── system.manifest
 ├── tsconfig.json
-├── SKILL.md                          # Auto-generated ≤30-line bootstrap card; checked via `verify`
+├── SKILL.md                          # Auto-generated <=500-token bootstrap card; checked via `verify`
 ├── lib/
 │   └── escrow_math.ts                # Pure stateless domain helpers (≤ 300 LOC)
@@ -30,10 +30,11 @@
+├── contracts/views/                  # [optional] ExternalView descriptors (empty in pure-SQL escrow demo)
 ├── views/
 │   ├── buyer_risk_profile.sql        # Scoped View (@cell, @key, @optional, @fence-cols, @volatile)
 │   └── escrow_queue.sql              # Priority keyset View (@priority, :cursor_priority, :cursor)
 ├── scenarios/
 │   └── escrow_e2e.ts                 # Deterministic E2E scenario (clock, 429, ambiguous Io, taint, isolation)
 └── .capcli/                          # Daemon-owned, .gitignore'd (relocatable via CAPCLI_STATE_DIR)
-    ├── private/                      # POSIX 0700 capcli:capcli (instance.json, capcli.db, keys/, snapshots/)
-    └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/contracts.d.ts, capcli.sock)
+    ├── private/                      # POSIX 0700 capcli:capcli (instance.json, capcli.db, keys/, servers/<id>/, snapshots/)
+    └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/{GUIDE.md,examples/minimal.cell.ts,contracts.d.ts}, capcli.sock)
 ```
 
 ---
@@ -74,6 +75,7 @@
 ```json
 {
   "env": "sim",
+  "profile": "embedded",
   "mirror_sync": false,
   "topology_mode": "standalone",
   "journal_archive_mode": "disabled",
@@ -609,7 +611,7 @@
 
 ### `.capcli/public/sdk/contracts.d.ts` (Generated Eden Type Surface)
 
-Generated `contracts.d.ts` augments `@capcli/sdk` (the five Eden interfaces live in `@capcli/sdk`); cells import `CellMessages`/`CellStates`/`TopicMessages`/`IoOperations`/`Views` from `@capcli/sdk`.
+Generated `contracts.d.ts` augments `@capcli/sdk` (the six Eden interfaces live in `@capcli/sdk`); cells import `CellMessages`/`CellStates`/`TopicMessages`/`IoOperations`/`Views` from `@capcli/sdk` (`ExternalViews` holds `ViewServer` overlays and is banned from `Cell.prefetch[]`).
 
 ```ts
 declare module "@capcli/sdk" {
@@ -645,6 +647,9 @@
       row: { order_id: string; risk_rank: number; status: string; buyer_account_id: string; gross_cents: number; row_epoch: number };
     };
   }
+  interface ExternalViews {
+    // Empty when no contracts/views/*.ts descriptors are declared
+  }
 }
 
 export {};
@@ -651,7 +656,7 @@
 
 ---
 
-## 9. Complete Operator & Agent Walkthrough (All 10 Verbs, All 5 Exit Codes, MCP)
+## 9. Complete Operator & Agent Walkthrough (All 12 Verbs, All 5 Exit Codes, MCP)
 
 ### Step A — Initialize, OpenAPI Sync, Secrets & Permits (`init`, `permit`)
 
@@ -668,6 +673,7 @@
 capcli init --refresh-surface
 capcli init worktree --slice escrow_order
+# (syncs sdk/GUIDE.md, sdk/examples/minimal.cell.ts, and local contracts.d.ts)
 
 # 2. Secret provisioning (stdin or CAPCLI_VAULT_* env; non-interactive without stdin exits 6: E_NEEDS_INPUT)
@@ -936,3 +942,35 @@
 capcli permit revoke perm_agt_81f2 --confirm
 capcli down
 ```
+
+### Step E — Optional External `ViewServer` Peer (`profile: "isolated"`, Zero Escrow Changes)
+
+```json
+// system.manifest (adds portable logical provider ID)
+{ "view_providers": ["graph"] }
+
+// .capcli/private/instance.json (deployment-specific; excluded from bundle_sha256)
+{
+  "profile": "isolated",
+  "servers": [
+    {
+      "id": "graph",
+      "kind": "view",
+      "bin": "/opt/ext/capcli-graph",
+      "bin_sha256": "<sha256>",
+      "data_dir": "private/servers/graph",
+      "read_after_write": true,
+      "max_restart_attempts": 5
+    }
+  ]
+}
+```
+
+```bash
+# Grant pull-only changefeed + query rights (one grammar)
+capcli permit grant --principal service --scope-key tenant_acme --rights "view:journal,view:graph.impact"
+
+# Query routes via query.route (waits on commit_seq; capcli re-hashes rows, checks taint/degraded, enforces <=500 tok cage)
+capcli query graph.impact '{"root":"n1"}' --scope-key tenant_acme --format json
+capcli status --caps                  # includes server lag_commit_seq, quarantined, degraded
+capcli data repair graph              # rebuild or inspect/replay quarantine.ndjson (survives rebuild)
+```
```

---

### `docs/package-graph.md` (Do Not Hand-Edit)

Regenerate after code lands via:

```bash
bun run scripts/gate/package-graph.ts
```

Expected generated delta: **11 packages** (`+ wire`, `+ io-server`, `+ sql-view-server`), updated AST edges, and **44 `DiagnosticCode`s** (`+ E_CURSOR_EXPIRED`, `store`, exit `4` or `1` — match your retry semantics in `diagnostics.core.ts` consistently).

**Tiny patch-1 fix:** In Part 1/3 line `### Threat Model (Two Isolation Zones)` was missing its leading `-` — remove that old line so only `### Threat Model (Three Isolation Zones)` remains.



**`x = 3`**

- **Part 1/3:** `examples/escrow-system/` patches (`instance.json`, `contracts.d.ts`, `SKILL.md`, `e2e.sh`) — zero cell/view/scenario churn *(below)*
- **Part 2/3:** New `examples/knowledge-graph-ext/` — system declarations, cells (`s.opaque()`, `.meta()`, bridge message), `contracts/views/graph_impact.ts`, SQL view, `contracts.d.ts`
- **Part 3/3:** New `examples/knowledge-graph-ext/` — `server/graph-server.ts` (`@capcli/wire`), `scenarios/graph_e2e.ts`, `e2e.sh`

---

### Part 1/3 — `examples/escrow-system/`

#### `examples/escrow-system/instance.json`
```diff
--- a/examples/escrow-system/instance.json
+++ b/examples/escrow-system/instance.json
@@ -1,5 +1,6 @@
 {
   "env": "sim",
+  "profile": "embedded",
   "mirror_sync": false,
   "topology_mode": "standalone",
   "journal_archive_mode": "disabled",
```

#### `examples/escrow-system/contracts.d.ts`
```diff
--- a/examples/escrow-system/contracts.d.ts
+++ b/examples/escrow-system/contracts.d.ts
@@ -122,4 +122,6 @@
       readonly row: { readonly policy_key: string; readonly high_value_cents: Int; readonly freeze_captures: Int; readonly row_epoch: Int };
     };
   }
+
+  interface ExternalViews {}
 }
```

#### `examples/escrow-system/e2e.sh`
```diff
--- a/examples/escrow-system/e2e.sh
+++ b/examples/escrow-system/e2e.sh
@@ -264,6 +264,7 @@
 test "$(file_bytes "$TMP_OUT")" -le 800
 "$BIN" status --caps >"$TMP_OUT"
 test "$(file_bytes "$TMP_OUT")" -le 600
+test "$(file_bytes "$WORK/SKILL.md")" -le 2000
 "$BIN" status --drift --format json >/dev/null
 "$BIN" query subsequences --format json >/dev/null
 step limit_validation
```

#### `examples/escrow-system/SKILL.md` *(full replacement — ~1.5 KB / ~385 tokens; zero table dumps)*
```markdown
# capcli — SKILL.md (auto-generated; do not edit)

## Laws
- Never touch `.capcli/` or SQLite directly; read via `query`/`inspect`, write via `emit`.
- Cells are pure sync state machines `(state, msg, views) -> effects[]`; runtime owns IO, secrets, retries, leases.
- `Permit` bounds `scope_key`, `rights`, `taint`, and `turn_budget`. Webhook/external input is `untrusted`.
- Default servers and polyglot `ViewServer` peers share one capability IPC; `ExternalViews` are read-only overlays (never `prefetch[]`).

## Turn 1
`capcli status --caps` -> `capcli inspect <cell|resource:id|view:id>` -> `capcli help <verb>`

## Loop
1. Read: `capcli query <view|provider.view> '<json>' --fields <cols> --budget 60`
2. Poll: `capcli query <view> '<json>' --since <tok> --fields <cols> --budget 60`
3. Check: `capcli emit <target> '<json>' --dry-run`
4. Write: `capcli emit <target> '<json>' --dedup-key <k> --if-state <tok> --intent "<why>" --wait` (blobs: `@blob:./path`)

## Wire Legend
`@Scope/View:CAS~ViewSig` header | `=:CAS` unchanged | `+` add `~` diff `-` del | `!big` truncated | `> next:` hint | `! err=` fault

## Exit Codes
- `0` OK
- `1` policy/contract — fix input or grant; do not blind-retry
- `4` conflict/fence — refetch, retry with fresh `--if-state <tok>`
- `5` engine/upstream/leak — check `status`, halt on `E_SECRET_LEAK`
- `6` needs input/approval/parked — stop & escalate `op_id`

## Hard Bans
- No retry loops on `E_PERMISSION_DENIED` (triggers `E_THRASH_COOLDOWN`).
- No re-emit on `E_IO_AMBIGUOUS`; run `data reconcile-io` first.
- No external `topic.*` or `io_reply` emits; no banned flags (`--force`).
- Never hand-edit `SKILL.md` or `contracts.d.ts`.

## Pointers
`status --caps|--drift|--attention` | `inspect <cell|trace|corr|session>` | `data repair <cell:pk|provider>` | code authors: `.capcli/worktree/sdk/GUIDE.md`
```

*Unchanged:* `cells/`, `lib/`, `resources/`, `views/`, `scenarios/`, `system.manifest`, `tsconfig.json`, `.capcli-root`.

Say **"next"** for **Part 2/3** (`examples/knowledge-graph-ext/` declarations, cells, SQL view, `contracts/views/graph_impact.ts`, `contracts.d.ts`).



### Part 2/3 — `examples/knowledge-graph-ext/` (Declarations, Cells, Views, Contracts)

#### `examples/knowledge-graph-ext/.capcli-root`
```json
{
  "instance_id": "6f3e2a91-8b4d-4c72-9e15-3a0d7c5b8210",
  "mirror": "none"
}
```

#### `examples/knowledge-graph-ext/system.manifest`
```json
{
  "capcli_version": "1.0.0",
  "view_providers": ["graph"],
  "limits": {
    "timeout_ms": 10000,
    "lease_ttl_ms": 30000,
    "max_attempts": 3,
    "max_prefetch_bytes": 1048576,
    "max_call_egress_bytes": 5242880,
    "max_indexes": 8,
    "max_webhook_payload_bytes": 1048576,
    "dedup_ttl_ms": 604800000,
    "max_pending_applies": 3,
    "max_journal_hot_days": 30
  },
  "blobs": {
    "max_upload_bytes": 10485760,
    "allowed_mime": ["application/json", "text/markdown"],
    "strict_blob_isolation": true
  }
}
```

#### `examples/knowledge-graph-ext/instance.json`
```json
{
  "env": "sim",
  "profile": "isolated",
  "mirror_sync": false,
  "topology_mode": "standalone",
  "journal_archive_mode": "disabled",
  "sim": { "mode": "mock" },
  "endpoints": {},
  "vault": { "backend": "aes256gcm" },
  "max_workers": 4,
  "servers": [
    {
      "id": "graph",
      "kind": "view",
      "bin": "./dist/graph-server",
      "bin_sha256": "REPLACE_WITH_COMPILED_BIN_SHA256",
      "data_dir": "private/servers/graph",
      "read_after_write": true,
      "max_restart_attempts": 5
    }
  ]
}
```

#### `examples/knowledge-graph-ext/tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "skipLibCheck": true,
    "paths": {
      "@capcli/protocol": ["./.capcli/worktree/protocol/index.ts", "./.capcli/public/protocol/index.ts", "../../packages/protocol/src/index.ts"],
      "@capcli/sdk": ["./.capcli/worktree/sdk/index.ts", "./.capcli/public/sdk/index.ts", "../../packages/sdk/src/index.ts"],
      "@capcli/wire": ["../../packages/wire/src/index.ts"]
    }
  },
  "include": ["cells/**/*.ts", "contracts/**/*.ts", "scenarios/**/*.ts", "contracts.d.ts"]
}
```

#### `examples/knowledge-graph-ext/cells/schema_def.ts`
```ts
import { cell, s } from "@capcli/sdk";

const fieldSpecSchema = s.object({
  name: s.string(),
  type: s.enum(["string", "number", "boolean"]),
  required: s.boolean(),
});

const schemaDefSchema = s.object({
  kind: s.string(),
  fields: s.array(fieldSpecSchema),
});

export const { manifest, handle, fixtures } = cell("schema_def")
  .doc("Data-defined soft-schema registry validated inside pure Cell handlers without bundle recompilation")
  .summary("Soft-schema registry")
  .partitioned("kind")
  .state(schemaDefSchema)
  .rights([])
  .messages({
    define: { schema: schemaDefSchema, requireClean: true },
  })
  .handlers({
    define: ({ payload, ctx }) =>
      payload.kind !== ctx.partitionKey ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })],
  })
  .fixtures((f) => [
    f.turn({
      name: "define_note_schema",
      golden: true,
      state: null,
      message: "define",
      payload: { kind: "note", fields: [{ name: "priority", type: "number", required: true }] },
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
```

#### `examples/knowledge-graph-ext/cells/item.ts`
```ts
import type { JcsValue } from "@capcli/protocol";
import { bind, cell, s } from "@capcli/sdk";

interface FieldRule {
  readonly name: string;
  readonly type: "string" | "number" | "boolean";
  readonly required: boolean;
}

const isValidOpaque = (props: Readonly<Record<string, JcsValue>>, rawRules: JcsValue | undefined): boolean => {
  if (!Array.isArray(rawRules)) return false;
  const rules = new Map<string, FieldRule>();
  for (const r of rawRules) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return false;
    const { name, type, required } = r as Record<string, JcsValue>;
    if (typeof name !== "string" || (type !== "string" && type !== "number" && type !== "boolean") || typeof required !== "boolean") {
      return false;
    }
    rules.set(name, { name, type, required });
  }
  for (const [k, v] of Object.entries(props)) {
    const rule = rules.get(k);
    if (!rule || typeof v !== rule.type) return false;
  }
  for (const rule of rules.values()) {
    if (rule.required && !(rule.name in props)) return false;
  }
  return true;
};

const itemStateSchema = s.object({
  id: s.string(),
  kind: s.ref("schema_def").index(),
  title: s.string(),
  links: s.array(s.string()),
  note: s.string().nullable(),
  props: s.opaque(),
});

export const { manifest, handle, fixtures } = cell("item")
  .doc("Knowledge-graph node with closed sealed core, data-defined s.opaque() properties, and explicit untrusted bridge msg")
  .summary("Graph node w/ soft props")
  .meta("role", "node")
  .partitioned("id")
  .state(itemStateSchema)
  .rights(["view:schema_def_by_kind"])
  .messages({
    upsert: {
      schema: s.object({
        id: s.string(),
        kind: s.ref("schema_def"),
        title: s.string(),
        links: s.array(s.string()),
        props: s.opaque(),
      }),
      prefetch: {
        schema: ["schema_def_by_kind", { kind: bind.payload("kind") }],
      },
      requireClean: true,
    },
    ingest_untrusted: {
      schema: s.object({ id: s.string(), kind: s.ref("schema_def"), title: s.string(), links: s.array(s.string()), props: s.opaque() }),
      prefetch: {
        schema: ["schema_def_by_kind", { kind: bind.payload("kind") }],
      },
      requireClean: false,
    },
    ext_patch: {
      schema: s.object({ id: s.string(), note: s.string() }),
      requireClean: false,
    },
  })
  .handlers({
    upsert: ({ state, payload, views, ctx }) => {
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      const def = views.schema.items.find((r) => r["kind"] === payload.kind);
      if (!def) return [ctx.fail("unknown_schema_kind")];
      if (!isValidOpaque(payload.props, def["fields"])) return [ctx.fail("invalid_soft_props")];
      return [ctx.mutate({ ...payload, note: state?.note ?? null })];
    },
    ingest_untrusted: ({ state, payload, views, ctx }) => {
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      const def = views.schema.items.find((r) => r["kind"] === payload.kind);
      if (!def) return [ctx.fail("unknown_schema_kind")];
      if (!isValidOpaque(payload.props, def["fields"])) return [ctx.fail("invalid_soft_props")];
      return [ctx.mutate({ ...payload, note: state?.note ?? null })];
    },
    ext_patch: ({ state, payload, ctx }) => {
      if (!state) return [ctx.fail("unknown_item")];
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      return [ctx.mutate({ ...state, note: payload.note })];
    },
  })
  .fixtures((f) => [
    f.turn({
      name: "upsert_validates_soft_props",
      golden: true,
      state: null,
      message: "upsert",
      payload: { id: "n1", kind: "note", title: "Root", links: ["n2"], props: { priority: 1 } },
      prefetched: {
        schema: { items: [{ kind: "note", fields: [{ name: "priority", type: "number", required: true }], row_epoch: 1 }] },
      },
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
```

#### `examples/knowledge-graph-ext/views/schema_def_by_kind.sql`
```sql
-- @cell schema_def
-- @key kind
-- @optional kind
SELECT
  partition_key AS kind,
  json_extract(json_state, '$.fields') AS fields,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'schema_def'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:kind IS NULL OR :kind = '*' OR partition_key = :kind)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY kind ASC
LIMIT :limit;
```

#### `examples/knowledge-graph-ext/views/item_list.sql`
```sql
-- @cell item
-- @key id
-- (sealed columns only — s.opaque() `$.props` is forbidden in SQL views)
SELECT
  partition_key AS id,
  json_extract(json_state, '$.kind') AS kind,
  json_extract(json_state, '$.title') AS title,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'item'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY id ASC
LIMIT :limit;
```

#### `examples/knowledge-graph-ext/contracts/views/graph_impact.ts`
```ts
import { externalView, int, s } from "@capcli/sdk";

export default externalView("graph", "impact")
  .doc("Transitive outbound graph impact traversal (aggregate taint; never allowed in Cell.prefetch[])")
  .taintPolicy("aggregate")
  .params(s.object({ root: s.string(), max_depth: s.int().optional() }))
  .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
  .simMock([{ id: "n2", depth: int(1), title: "Downstream" }])
  .build();
```

#### `examples/knowledge-graph-ext/contracts.d.ts`
```ts
import type { Int, JcsObject } from "@capcli/protocol";

declare module "@capcli/sdk" {
  interface CellMessages {
    readonly "item.ext_patch": { readonly id: string; readonly note: string };
    readonly "item.ingest_untrusted": {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly "item.upsert": {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly "schema_def.define": {
      readonly fields: readonly { readonly name: string; readonly required: boolean; readonly type: "string" | "number" | "boolean" }[];
      readonly kind: string;
    };
  }

  interface CellStates {
    readonly item: {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly note: string | null;
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly schema_def: {
      readonly fields: readonly { readonly name: string; readonly required: boolean; readonly type: "string" | "number" | "boolean" }[];
      readonly kind: string;
    };
  }

  interface TopicMessages {}
  interface IoOperations {}

  interface Views {
    readonly item_list: {
      readonly params: Record<string, never>;
      readonly row: { readonly id: string; readonly kind: string; readonly row_epoch: Int; readonly title: string };
    };
    readonly schema_def_by_kind: {
      readonly params: { readonly kind?: string | null | undefined };
      readonly row: { readonly fields: JcsObject[]; readonly kind: string; readonly row_epoch: Int };
    };
  }

  interface ExternalViews {
    readonly "graph.impact": {
      readonly params: { readonly max_depth?: Int | undefined; readonly root: string };
      readonly row: { readonly depth: Int; readonly id: string; readonly title: string };
    };
  }
}
```

#### `examples/knowledge-graph-ext/SKILL.md`
Byte-identical to `examples/escrow-system/SKILL.md` (proves constant-size `<= 500`-token scaling invariance).

Say **"next"** for **Part 3/3** (`server/graph-server.ts`, `scenarios/graph_e2e.ts`, `e2e.sh`).


### Part 3/3 — `examples/knowledge-graph-ext/` (`server/`, `scenarios/`, `e2e.sh`)

#### `examples/knowledge-graph-ext/server/graph-server.ts` *(raw `@capcli/wire`, zero `@capcli/ext-sdk`)*
```ts
import {
  type ChangefeedEntry,
  appendQuarantine,
  countQuarantine,
  loadCursor,
  openWireClient,
  saveCursorAtomic,
  serveFrames,
} from "@capcli/wire";

interface NodeRec {
  readonly id: string;
  readonly title: string;
  readonly links: readonly string[];
  readonly taint: "clean" | "untrusted";
}

const socketPath = process.env["CAPCLI_CHAN_SOCKET"] ?? "";
const token = process.env["CAPCLI_CHAN_TOKEN"] ?? "";
const dataDir = process.env["CAPCLI_SERVER_DATA_DIR"] ?? "";
const kernelSocket = process.env["CAPCLI_KERNEL_SOCKET"] ?? "";

const graph = new Map<string, Map<string, NodeRec>>();
let highWaterCommitSeq = 0;
let activeBundleSha = "";
let rebuilding = false;
let quarantinedCount = countQuarantine(dataDir);
const waiters = new Set<() => void>();

const notifyWaiters = (): void => {
  for (const wake of waiters) wake();
  waiters.clear();
};

const waitForCommitSeq = async (minSeq: number, timeoutMs: number): Promise<boolean> => {
  if (highWaterCommitSeq >= minSeq) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiters.delete(check);
      resolve(highWaterCommitSeq >= minSeq);
    }, timeoutMs);
    const check = (): void => {
      if (highWaterCommitSeq < minSeq) return;
      clearTimeout(timer);
      waiters.delete(check);
      resolve(true);
    };
    waiters.add(check);
  });
};

const upsertNode = (scope: string, id: string, deleted: boolean, state: unknown, taint: "clean" | "untrusted"): void => {
  let bucket = graph.get(scope);
  if (!bucket) {
    bucket = new Map();
    graph.set(scope, bucket);
  }
  if (deleted) {
    bucket.delete(id);
    return;
  }
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    throw new Error("invalid_node_state");
  }
  const rec = state as Record<string, unknown>;
  if (typeof rec["title"] !== "string" || !Array.isArray(rec["links"]) || !rec["links"].every((l) => typeof l === "string")) {
    throw new Error("invalid_node_fields");
  }
  bucket.set(id, { id, title: rec["title"], links: rec["links"], taint });
};

const applyEntry = (entry: ChangefeedEntry): void => {
  if (entry.kind === "bundle_changed") {
    activeBundleSha = entry.to_sha;
    throw new Error("BUNDLE_CHANGED_REBUILD");
  }
  try {
    upsertNode(entry.scope_key, entry.partition_key, entry.deleted_at !== null, entry.post_state, entry.taint);
  } catch (err) {
    appendQuarantine(dataDir, { commit_seq: entry.commit_seq, reason: err instanceof Error ? err.message : "bad_row" });
    quarantinedCount += 1;
  }
};

const client = openWireClient({ socket: kernelSocket, token });

const bootstrapSnapshot = async (): Promise<void> => {
  rebuilding = true;
  try {
    graph.clear();
    const snap = await client.logSnapshot({ cell_types: ["item"], mode: "state" });
    for (const row of snap.entries) {
      upsertNode(row.scope_key, row.partition_key, false, row.post_state, row.taint);
    }
    highWaterCommitSeq = snap.snapshot_commit_seq;
    activeBundleSha = snap.bundle_sha;
    saveCursorAtomic(dataDir, { after_seq: highWaterCommitSeq, bundle_sha: activeBundleSha });
    notifyWaiters();
  } finally {
    rebuilding = false;
  }
};

const tailLoop = async (): Promise<never> => {
  const saved = loadCursor(dataDir);
  if (!saved) {
    await bootstrapSnapshot();
  } else {
    highWaterCommitSeq = saved.after_seq;
    activeBundleSha = saved.bundle_sha;
  }
  for (;;) {
    try {
      const page = await client.logTail({
        after_seq: highWaterCommitSeq,
        limit: 128,
        outcomes: ["committed"],
        meta_tags: { role: "node" },
        mode: "state",
      });
      for (const entry of page.entries) applyEntry(entry);
      // Always advance to high_water_commit_seq even when 0 entries matched (prevents I6 deadlocks)
      highWaterCommitSeq = page.high_water_commit_seq;
      saveCursorAtomic(dataDir, { after_seq: highWaterCommitSeq, bundle_sha: activeBundleSha });
      notifyWaiters();
      if (page.entries.length === 0) await Bun.sleep(25);
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? String(err.code) : "";
      const msg = err instanceof Error ? err.message : "";
      if (code === "E_CURSOR_EXPIRED" || msg === "BUNDLE_CHANGED_REBUILD") {
        await bootstrapSnapshot();
        continue;
      }
      await Bun.sleep(100);
    }
  }
};

const impactQuery = (scope: string, root: string, maxDepth: number) => {
  const bucket = graph.get(scope);
  if (!bucket || !bucket.has(root)) return { items: [], taint: "clean" as const };
  const visited = new Set<string>([root]);
  const queue: { id: string; depth: number }[] = [{ id: root, depth: 0 }];
  const items: { id: string; depth: number; title: string }[] = [];
  let aggTaint: "clean" | "untrusted" = "clean";

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) break;
    const node = bucket.get(cur.id);
    if (!node) continue;
    // Aggregate taint: touching ANY untrusted node poisons the entire traversal envelope
    if (node.taint === "untrusted") aggTaint = "untrusted";
    items.push({ id: node.id, depth: cur.depth, title: node.title });
    if (cur.depth >= maxDepth) continue;
    for (const nextId of node.links) {
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      queue.push({ id: nextId, depth: cur.depth + 1 });
    }
  }
  return { items, taint: aggTaint };
};

serveFrames({ socket: socketPath, token }, async (req) => {
  if (req.method === "health") {
    return { ok: !rebuilding, high_water_commit_seq: highWaterCommitSeq, rebuilding, degraded: quarantinedCount > 0, quarantined_count: quarantinedCount };
  }
  if (req.method === "repair") {
    // quarantine.ndjson is preserved across rebuilds
    await bootstrapSnapshot();
    return { rebuilt: true, high_water_commit_seq: highWaterCommitSeq, quarantined_count: quarantinedCount };
  }
  if (req.method === "query" && req.view === "impact") {
    const minSeq = typeof req.min_commit_seq === "number" ? req.min_commit_seq : 0;
    const caughtUp = minSeq > 0 ? await waitForCommitSeq(minSeq, 500) : true;
    const root = typeof req.params["root"] === "string" ? req.params["root"] : "";
    const maxDepth = typeof req.params["max_depth"] === "number" ? req.params["max_depth"] : 8;
    const { items, taint } = impactQuery(req.scope_key, root, maxDepth);
    // Intentionally omits result_sha256 — capcli surface computes result_sha256 + ViewSig itself
    return {
      items,
      pagination: { has_more: false, next_cursor: null },
      read_epoch: highWaterCommitSeq,
      stale_snapshot: !caughtUp || rebuilding,
      degraded: quarantinedCount > 0,
      quarantined_count: quarantinedCount,
      taint,
    };
  }
  throw new Error(`unsupported_rpc:${req.method}`);
});

await client.serverRegister({ id: "graph", kind: "view", views: ["impact"] });
void tailLoop();
```

#### `examples/knowledge-graph-ext/scenarios/graph_e2e.ts` *(offline `verify` — never spawns `graph-server`)*
```ts
import { int, scenario } from "@capcli/sdk";

export default scenario("graph_soft_schema_and_taint_wall")
  .scope("tenant_acme")
  .run(async (t) => {
    t.emit("schema_def:note.define", {
      kind: "note",
      fields: [
        { name: "priority", type: "number", required: true },
        { name: "tag", type: "string", required: false },
      ],
    });
    await t.drain();

    t.emit("item:n1.upsert", { id: "n1", kind: "note", title: "Root", links: ["n2"], props: { priority: 1 } });
    await t.drain();
    t.assertCell("item", "n1", (st) => st?.title === "Root");

    t.assertDenied(
      () => t.emit("item:n_bad.upsert", { id: "n_bad", kind: "note", title: "Bad", links: [], props: { unknown: true } }),
      "E_CONTRACT_VIOLATION",
    );

    t.assertDenied(
      () => t.emitUntrusted("item:n2.upsert", { id: "n2", kind: "note", title: "X", links: [], props: { priority: 1 } }),
      "E_TAINT_REJECTED",
    );

    t.emitUntrusted("item:n2.ingest_untrusted", { id: "n2", kind: "note", title: "External", links: ["n3"], props: { priority: 2 } });
    t.emitUntrusted("item:n1.ext_patch", { id: "n1", note: "annotated" });
    await t.drain();
    t.assertCell("item", "n1", (st) => st?.note === "annotated");

    const rows = t.query("item_list", { limit: 10 });
    t.assert(rows.items.length === 2, "expected 2 sealed item rows");
    t.asScope("tenant_other", (other) => {
      t.assert(other.query("item_list", { limit: 10 }).items.length === 0, "cross-tenant leak");
    });

    // ExternalView uses contracts/views/graph_impact.ts simMock offline
    const impact = t.query("graph.impact", { root: "n1", max_depth: int(2) });
    t.assert(impact.items.length === 1 && impact.items[0]?.id === "n2", "expected offline simMock");
  });
```

#### `examples/knowledge-graph-ext/e2e.sh`
```sh
#!/usr/bin/env sh
set -eu
exec </dev/null
unset CAPCLI_ENDPOINT CAPCLI_PERMIT
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BIN=${CAPCLI_BIN:-$REPO_ROOT/dist/capcli}
test -x "$BIN"
WORK=$(mktemp -d)
TMP_OUT="$WORK/.e2e.out"
TMP_ERR="$WORK/.e2e.err"
DAEMON_LOG="$WORK/.e2e.daemon.log"
DAEMON_PID=""

wait_down() {
  [ -n "$DAEMON_PID" ] || return 0
  kill "$DAEMON_PID" 2>/dev/null || true
  sleep 0.5
  kill -9 "$DAEMON_PID" 2>/dev/null || true
  wait "$DAEMON_PID" 2>/dev/null || true
  DAEMON_PID=""
}
cleanup() {
  RC=$?
  trap - EXIT INT TERM
  [ "$RC" -eq 0 ] || { tail -n 100 "$DAEMON_LOG" >&2 || true; cat "$TMP_OUT" "$TMP_ERR" >&2 || true; }
  "$BIN" down >/dev/null 2>&1 || true
  wait_down
  rm -rf "$WORK"
  exit "$RC"
}
trap cleanup EXIT

cp -R "$SCRIPT_DIR/cells" "$SCRIPT_DIR/contracts" "$SCRIPT_DIR/views" "$SCRIPT_DIR/scenarios" "$SCRIPT_DIR/server" "$WORK/"
cp "$SCRIPT_DIR/system.manifest" "$SCRIPT_DIR/tsconfig.json" "$WORK/"
mkdir -p "$WORK/dist"
bun build "$WORK/server/graph-server.ts" --compile --outfile "$WORK/dist/graph-server" >/dev/null
GRAPH_SHA=$(bun -e 'const c=require("node:crypto"),f=require("node:fs"); console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"));' "$WORK/dist/graph-server")

cd "$WORK"
export CAPCLI_STATE_DIR="$WORK/.capcli"
"$BIN" init --env sim >/dev/null
bun -e 'const f=require("node:fs"); const c=JSON.parse(f.readFileSync(process.argv[1],"utf8")); c.servers[0].bin=process.argv[2]; c.servers[0].bin_sha256=process.argv[3]; f.writeFileSync(process.argv[4],JSON.stringify(c,null,2));' \
  "$SCRIPT_DIR/instance.json" "$WORK/dist/graph-server" "$GRAPH_SHA" "$CAPCLI_STATE_DIR/private/instance.json"

ROOT_TOKEN=$(cat "$CAPCLI_STATE_DIR/private/keys/root.key")
export CAPCLI_PERMIT="$ROOT_TOKEN"
"$BIN" init --refresh-surface >/dev/null
test "$(bun -e 'console.log(require("node:fs").statSync("SKILL.md").size)')" -le 2000

"$BIN" verify >/dev/null
"$BIN" apply --env sim --intent "boot knowledge graph microkernel" >/dev/null

AGT_TOKEN=$(bun -e 'console.log(JSON.parse(process.argv[1]).token)' "$("$BIN" permit grant --principal agent --scope-key tenant_acme --turn-budget 100 --rights "emit:schema_def.define,emit:item.upsert,view:item_list,view:graph.impact,view:turns" --format json)")
EXT_TOKEN=$(bun -e 'console.log(JSON.parse(process.argv[1]).token)' "$("$BIN" permit grant --principal service --taint untrusted --scope-key tenant_acme --rights "emit:item.ingest_untrusted,emit:item.ext_patch" --format json)")

"$BIN" up --env sim >"$DAEMON_LOG" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 150); do "$BIN" status --format json >"$TMP_OUT" 2>"$TMP_ERR" && grep -q '"can_invoke_now":true' "$TMP_OUT" && break; sleep 0.1; done

# Clean root -> untrusted hop -> clean leaf
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit schema_def:note.define '{"kind":"note","fields":[{"name":"priority","type":"number","required":true}]}' --wait >/dev/null
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n1.upsert '{"id":"n1","kind":"note","title":"Root","links":["n2"],"props":{"priority":1}}' --wait >/dev/null
CAPCLI_PERMIT="$EXT_TOKEN" "$BIN" emit item:n2.ingest_untrusted '{"id":"n2","kind":"note","title":"Untrusted","links":["n3"],"props":{"priority":2}}' --wait >/dev/null
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n3.upsert '{"id":"n3","kind":"note","title":"Leaf","links":[],"props":{"priority":3}}' --wait >/dev/null

# 1. Read-after-write + aggregate taint propagation (A_clean -> B_untrusted -> C_clean => untrusted!)
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n1","max_depth":4}' --format json >"$TMP_OUT"
bun -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(r.items.length!==3||r.taint!=="untrusted"||!r.result_sha256) process.exit(1);' "$TMP_OUT"

# 2. SIGKILL graph-server: kernel writes still exit 0; provider reads fail exit 5 E_IO_UPSTREAM
pkill -9 -f "$WORK/dist/graph-server"
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" emit item:n4.upsert '{"id":"n4","kind":"note","title":"DuringOutage","links":[],"props":{"priority":4}}' --wait >/dev/null
set +e
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n4"}' --format json >"$TMP_OUT" 2>"$TMP_ERR"
KILL_RC=$?
set -e
test "$KILL_RC" -eq 5
grep -q 'E_IO_UPSTREAM' "$TMP_OUT"

# 3. Auto-restart + explicit rebuild via `data repair graph`
for _ in $(seq 1 100); do "$BIN" data repair graph >/dev/null 2>&1 && break; sleep 0.2; done
CAPCLI_PERMIT="$AGT_TOKEN" "$BIN" query graph.impact '{"root":"n4"}' --format json >"$TMP_OUT"
bun -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(r.items.length!==1||r.items[0].id!=="n4"||r.taint!=="clean") process.exit(1);' "$TMP_OUT"

# 4. Private server dir containment (no capcli.db / vault.key inside)
test ! -e "$CAPCLI_STATE_DIR/private/servers/graph/capcli.db"
test ! -e "$CAPCLI_STATE_DIR/private/servers/graph/vault.key"

"$BIN" down >/dev/null
wait_down
```

**All 3/3 doc parts and 3/3 example parts complete.** Next step: implement Phase 0 (`SKILL.md` <= 500 tokens + `sdk/GUIDE.md` + `minimal.cell.ts` + `< 0.90` coverage fix) before touching a single line of kernel IPC.



```markdown
# `workorder.md` — Day-1 Canonical Microkernel Refactor (4 Parallel Agents)

## Global Laws (Every Agent — Hard Fail on Violation)
- **Day-1 canonical only:** zero backward-compat shims, zero deprecated aliases, zero re-export wrappers, zero `v2 -> v3` migration prose.
- **Strict file-concern split:**
  - `*.types.ts` — pure types only (zero runtime code)
  - `*.core.ts` — pure deterministic logic only (zero I/O, `Date`, `process`, `fs`, network, sockets)
  - `*.repo.ts` — SQLite SQL only (zero policy, zero cross-table orchestration, zero I/O outside `StoreSession`)
  - `*.adapter.ts` — **`packages/runtime/src/` ONLY** (sole `node:*`/`bun:*` owner; zero `adapter -> core` or `adapter -> adapter`)
  - `*.wire.ts` — thin orchestration wiring `core` + `repo` + `runtime` adapters
- **Code bans:** zero `as`, zero `any`, zero `TODO`/`FIXME`, zero duplicate validators, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`.
- **DAG (strict, acyclic, 11 packages):**
  `protocol -> runtime -> sdk -> wire -> engine -> {io-server, sql-view-server} -> governance -> surface -> client -> cli`
- **Isolation bans:**
  - Zero `dyffr` identifiers/strings, `cbor*`, or `blake3*` in `protocol`, `runtime`, `sdk`, `wire`, `engine`, `io-server`, `sql-view-server`, `governance`.
  - Zero `@dyffr` in `cli`. Zero Rust/native deps in `packages/*`.
  - `protocol`, `sdk`, `wire` must pass `tsc` with `types: []` (Node `>=18` + Bun `>=1.2.15`, zero `node:*`/`bun:*`).
  - `Cell.prefetch[]` accepts SQL `Views` only (`ExternalViews` banned at TS compile time AND `verify`).
  - `s.opaque()` is banned from SQL projection/`json_extract` AND `view_fence` (no `s.json()`).
  - Never create `ext.batch`, `ext.manifest`, `ext.transform`, `ext.ephemeral`, or `@capcli/ext-sdk`.

---

## Frozen Cross-Agent Contract Seam (Do Not Rename)

```ts
// @capcli/protocol
export type IsolationProfile = "embedded" | "isolated";
export type DiagnosticCode = /* existing 43 codes */ | "E_CURSOR_EXPIRED"; // 44 total, store.*, exit 4
export type TaintPolicy = "aggregate" | "clean_only";
export type SchemaMetaMap = Readonly<Record<string, string | number | boolean>>;
// SchemaNode adds: { readonly kind: "opaque"; readonly meta: SchemaMeta }
// SchemaMeta adds: readonly tags?: SchemaMetaMap | undefined
// CellManifest adds: readonly meta?: SchemaMetaMap | undefined
// RuntimeMetaRow adds: readonly commit_seq: number
// SystemManifest adds: readonly view_providers?: readonly string[] | undefined
// InstanceConfig adds:
//   readonly profile: IsolationProfile
//   readonly servers: readonly ServerConfig[]
//   ServerConfig = { id, kind: "view" | "io" | "sql_view" | "gov" | "surface", bin?, bin_sha256?, data_dir, read_after_write, max_restart_attempts }
// TOKEN_CAGE adds: SKILL_MD_TOKENS: 500
// Unified rights: "view:journal" | `view:${string}.${string}` | `outbox:claim:${string}` | "bundle:swap"
// IPC RPCs (ipc.types.ts + ipc-codec.core.ts):
//   "log.snapshot" | "log.tail" | "outbox.claim" | "outbox.complete"
//   "bundle.swap" | "server.register" | "query.route" | "health" | "repair"
// ChangefeedEntry =
//   | { kind: "row"; commit_seq; seq; state_epoch; schema_ver; cell_type; partition_key; scope_key; taint; deleted_at; ctx_ts; post_state: JcsValue | null; meta?: SchemaMetaMap }
//   | { kind: "bundle_changed"; commit_seq; from_sha: string | null; to_sha: string; direction: "forward" | "rollback"; schema_hash: string }
// ExternalViewSpec = { provider, view, doc, taint_policy: TaintPolicy, params: SchemaNode, row: SchemaNode, sim_mock: readonly JcsObject[] }
// QueryRouteResult (from peer; NO result_sha256 trusted):
//   { items, pagination, read_epoch, stale_snapshot?, degraded?, quarantined_count?, taint: Taint }

// @capcli/sdk
// contracts.types.ts adds 6th interface: ExternalViews
// s.opaque(): SchemaDef<JcsObject>
// SchemaDef.meta(k, v) & CellBuilder.meta(k, v)
// externalView(provider, view) -> phased builder returning ExternalViewSpec

// @capcli/wire (PURE — transport-injected, zero node:*/bun:*)
// WireTransport = { request, serve, loadCursor, saveCursorAtomic, appendQuarantine, countQuarantine, sleep }
// createWireClient(transport), createWireServer(transport, handler)
```

---

## Agent A — Contracts, Runtime Isolation, SDK & Pure Wire
**Exclusive write scope:** `packages/protocol/**`, `packages/runtime/**`, `packages/sdk/**`, `packages/wire/**` *(new)*

### `packages/protocol/src/`
- `wire.types.ts` + `diagnostics.core.ts`: add `"E_CURSOR_EXPIRED"` (`store` domain, exit `4`, retryable `false`; 43 → **44** codes).
- `schema.types.ts` + `schema-traverse.core.ts` + `schema-validate.core.ts`: add `{ kind: "opaque" }` node (validates bounded `isJcsObject`, rejects primitives/arrays); add `tags?: SchemaMetaMap` on `SchemaMeta`.
- `cell.types.ts`: add `meta?: SchemaMetaMap` on `CellManifest`.
- `engine.types.ts`: add `commit_seq: number` on `RuntimeMetaRow`; add `degraded?: boolean`, `quarantined_count?: number`, `taint?: Taint` on `ViewEnvelope`.
- `system.types.ts` + `manifest.core.ts`: add `view_providers?: readonly string[]` on `SystemManifest`, `profile` + `servers` on `InstanceConfig`, `external_views?: Readonly<Record<string, ExternalViewSpec>>` on `RegistryJson`, `meta?: SchemaMetaMap` on `RegistryCellEntry`.
- `limits.core.ts`: add `SKILL_MD_TOKENS: 500` to `TOKEN_CAGE`.
- `command-contract.core.ts`: allow `<provider>.<view>` target on `query` and `<provider>` target on `data repair` (no new verbs, no new universal flags).
- **Create** `external-view.types.ts`: `TaintPolicy`, `ExternalViewSpec`.
- **Create** `ipc.types.ts`: `IsolationProfile`, `ServerConfig`, `ServerHealth`, `ChangefeedEntry`, all 9 IPC req/res shapes (`LogSnapshot*`, `LogTail*`, `OutboxClaim*`, `OutboxComplete*`, `BundleSwap*`, `ServerRegister*`, `QueryRoute*`, `Repair*`).
- **Create** `ipc-codec.core.ts`: length-prefixed JSON frame encode/decode + strict closed-key validation (`assertClosedKeys`, zero `as`).
- `index.ts`: export new types/cores directly (zero aliases).

### `packages/runtime/src/`
- `socket.adapter.ts`: keep `unix://` `0700` dir + `SO_PEERCRED` (`peerUid()`); add Windows Named Pipe owner-only DACL path behind the same `listenSocket`/`connectSocket` interface; zero adapter→adapter imports.
- `sandbox.adapter.ts`: add `prepareServerSpawn(plan)` for `profile: "isolated"` (separate UID / `bwrap` / `sandbox-exec` / Windows restricted token + `rlimit`/Job Objects; explicit typed error on failure — never downgrade silently to `embedded`).
- `index.ts`: export `prepareServerSpawn` and pipe/socket helpers.

### `packages/sdk/src/`
- `contracts.types.ts`: add 6th augmentation interface `ExternalViews`.
- `builder.phase.types.ts`: add `ContractExternalViewsMap` (strictly **disjoint** from `ContractViewsMap` and `PrefetchSlotAny`).
- `builder.types.ts` + `schema.core.ts`: add `s.opaque()` and `.meta(k, v)` on `SchemaDef` & `CellBuilder`.
- `cell-builder.core.ts` + `cell-normalize.core.ts`: carry `meta` into `CellManifest.meta`.
- **Create** `external-view.types.ts` + `external-view.core.ts`: phased `externalView(provider, view)` builder (`.doc()`, `.taintPolicy()`, `.params()`, `.row()`, `.simMock()`, `.build()` → `ExternalViewSpec`; camelCase→snake_case boundary).
- `resource-scenario.types.ts`: allow `TypedScenarioHarness.query` over `ContractViewsMap & ContractExternalViewsMap`; keep `Cell.prefetch[]` restricted to `ContractViewsMap`.
- `worker.wire.ts`: throw typed fail if `externalView()` is invoked in a cold cell worker (same guard as `resource()`/`scenario()`).
- `index.ts`: export `externalView` + `ExternalViews`.

### `packages/wire/` *(new package — pure, zero `node:*`/`bun:*`)*
- `package.json` (`deps: { "@capcli/protocol": "1.0.0" }`), `tsconfig.json` (`types: []`).
- `src/wire.types.ts`: `WireTransport`, `CursorState`, `QuarantineEntry`, `WireHandler`.
- `src/frame.core.ts`: delegates framing to `@capcli/protocol` `ipc-codec.core.ts` + token comparison hook (injected).
- `src/cursor.core.ts`: cursor & quarantine NDJSON parse/encode/count helpers.
- `src/client.core.ts`: `createWireClient(transport)` (`logSnapshot`, `logTail`, `outboxClaim`, `outboxComplete`, `bundleSwap`, `serverRegister`, `queryRoute`) + `createWireServer(transport, handler)`.
- `src/index.ts` + `test/wire.test.ts`.

**Agent A Done When:** `tsc` passes on `protocol` (`types: []`), `sdk` (`types: []` + `tsconfig.worker.json`), `wire` (`types: []`), `runtime`; unit tests prove `E_CURSOR_EXPIRED`, `s.opaque()`, `externalView()`, `ipc-codec.core.ts`, and `wire` cursor/framing round-trips.

---

## Agent B — Slim Kernel (`engine`) + Extracted Servers (`io-server`, `sql-view-server`)
**Exclusive write scope:** `packages/engine/**`, `packages/io-server/**` *(new)*, `packages/sql-view-server/**` *(new)*

### `packages/engine/` (`capcli-k` — sole `capcli.db` writer + `root.key` owner; **zero `vault.key` reads, zero HTTP egress, zero RO SQL view pool**)
- **Move OUT** (delete from `engine` after moving — zero leftover re-export shims!):
  - To `packages/io-server/src/`: `io.core.ts`, `io.wire.ts`, `io-exec.wire.ts`, `io-sim.wire.ts`, `http-egress.core.ts`, `http-egress.wire.ts`, `webhook.core.ts`, `webhook.wire.ts`, `webhook-http.wire.ts`, `vault-env.core.ts`, `vault-files.wire.ts`, `vault-policy.core.ts`, `vault.wire.ts`, `civil-date.core.ts`.
  - To `packages/sql-view-server/src/`: `view.core.ts`, `view.repo.ts`, `view.wire.ts`.
- **Schema v3 (`store-schema.core.ts`, canonical fresh schema — `user_version = 3`):**
  - `runtime_meta`: add `commit_seq INTEGER NOT NULL DEFAULT 0`.
  - `journal`: add `commit_seq`, `state_epoch`, `schema_ver`, `taint`, `deleted_at`, `post_state_zst BLOB`.
  - Add boot index `idx_journal_commit_seq ON journal(commit_seq)`.
- **Repos & txn:**
  - `store.types.ts` + `row-decode.core.ts`: update `JournalRow`/`JournalInsert`/`JournalSqlRow`; add `OutboxLease`, `ServerEntry`.
  - `store-txn.core.ts`: add `bumpCommitSeq(db)` (cells mutate/delete + `bundle_changed` ONLY; separate from `bumpWriteSeq(db)`).
  - `journal.repo.ts`: insert new columns; add `readJournalSnapshotRows`, `readJournalTailRows`, `readMinRetainedCommitSeq`, `insertBundleChangedInTxn`.
  - `outbox.repo.ts`: add `claimOutboxLeases(store, resourceIds, limit, nowMs)` (flushes `WalMirror` first for `at_most_once`!) and `settleOutboxFromServer(store, settle, nowMs)`.
  - `turn-commit.wire.ts`: write `commit_seq`, `state_epoch`, `schema_ver`, `taint`, `deleted_at`, `post_state_zst`.
  - `cutover.repo.ts` + `cutover.wire.ts`: bump `commit_seq` and emit `bundle_changed { from_sha, to_sha, direction, schema_hash }`.
- **Decouple vault from kernel:**
  - `execution-context.wire.ts`, `dispatch-admit.wire.ts`, `dispatch-exec.wire.ts`, `dispatch-commit.wire.ts`: remove ALL `vault.wire.ts` imports and `vault.key` reads. Keep schema-based `redactSecrets` in `secret-leak.core.ts`; trust `E_SECRET_LEAK` flags returned by `io-server` via `outbox.complete` to quarantine/revoke permits.
  - `dispatch-claim.wire.ts`: route `executeTurnPrefetches` strictly via `sql-view-server` client handle (injected callback — zero direct `view.wire.ts` import).
- **Config, registry & rights:**
  - `instance-config.core.ts`: decode `profile` and `servers[]` (closed keys; reject `bin` paths without valid `bin_sha256` under `isolated`).
  - `registry-schema.core.ts` + `registry.core.ts` + `registry.types.ts`: decode `opaque`, `tags`, `meta`, `view_providers`, `external_views`.
  - `permit.core.ts`: match `view:journal`, `view:<provider>.<view>`, `outbox:claim:<res>`, `bundle:swap` in `matchPermitRightCore` (single grant grammar).
- **Create new kernel modules:**
  - `log.core.ts` — filter/cursor checks, `E_CURSOR_EXPIRED` predicate, `high_water_commit_seq` calculation (advances even on 0 matched rows!).
  - `log.wire.ts` — `handleLogSnapshot`, `handleLogTail` on RO pool (post-redaction only).
  - `bus.core.ts` — registered server table, right enforcement, read-after-write `min_commit_seq` propagation, aggregate taint/degraded envelope checks.
  - `bus.wire.ts` — uniform IPC broker (`log.*`, `outbox.*`, `bundle.swap`, `server.register`, `query.route`, `repair`) + server supervisor (`embedded` in-proc pipe | `isolated` `prepareServerSpawn` + `bin_sha256` check + `CAPCLI_CHAN_TOKEN` + exponential restart + `SIGTERM` drain). **Enforce** `data_dir`/socket strictly inside `<state>/private/servers/<id>/` (reject absolute, `../`, symlinks).
- `index.ts`: clean exports (zero deleted-module aliases). Update `engine/package.json`.

### `packages/io-server/` *(new; deps: `protocol`, `runtime`, `wire`)*
- Move all IO/egress/webhook/vault files here; **sole `vault.key` owner**.
- **Create** `src/server.wire.ts`: polls `outbox.claim`, decrypts vault secrets locally, runs IP-pinned HTTP + `assertNoVaultLeak()` pre-reply gate, replies `outbox.complete` (sends `E_SECRET_LEAK` if echo detected), hosts `POST /webhooks/<resource_id>` + `/metrics`.
- Add `package.json`, `tsconfig.json`, `src/index.ts`, `test/io-server.test.ts`.

### `packages/sql-view-server/` *(new; deps: `protocol`, `runtime`, `wire`)*
- Move `view.core.ts`, `view.repo.ts`, `view.wire.ts` here.
- **Create** `src/server.wire.ts`: opens `capcli.db` `{ readonly: true }` only, registers via `server.register` (`kind: "sql_view"`), serves SQL views + `Cell.prefetch[]`.
- Add `package.json`, `tsconfig.json`, `src/index.ts`, `test/sql-view-server.test.ts`.

**Agent B Done When:** `engine` has zero `vault.wire.ts`/`io*.ts`/`webhook*.ts`/`view*.ts` imports; `io-server` owns `vault.key`; `sql-view-server` opens RO only; `log.tail` advances `high_water_commit_seq` on 0 matches and throws `E_CURSOR_EXPIRED`; `bundle_changed` frame emits on cutover; `SIGKILL` of a `ViewServer` leaves `emit` at `exit 0` and fails `query` with `E_IO_UPSTREAM`.

---

## Agent C — Governance (`gov-server` Peer)
**Exclusive write scope:** `packages/governance/**`

- Update `packages/governance/package.json`: add `@capcli/io-server` and `@capcli/sql-view-server` (for `fetchWithHardenedRedirects`, `classifyIoResponse`, `executeViewQuery` in `openapi.wire.ts`, `scenario-outbox.wire.ts`, `verify-views.wire.ts`).
- `staging.core.ts` + `staging.wire.ts` + `verify.types.ts`: stage `contracts/views/*.ts` alongside `resources/*.ts` (`externalViewSources`, `externalViews`).
- `bundler-bootstrap.core.ts` + `bundler.wire.ts` + `loaded-cells.core.ts`: load & validate `ExternalViewSpec` offline (**never** spawn external server binaries!).
- `bundle-seed.core.ts`: include `contracts/views/*.ts` in `bundle_sha256` and emit `external_views` into `registry.json`.
- `registry-mapper.core.ts`: pass `CellManifest.meta` verbatim into `RegistryCellEntry.meta`.
- `contracts-dts.core.ts`: emit `ExternalViews` (6th interface) strictly separate from `Views`.
- `graph-refs.core.ts`: hard-fail (`E_VERIFY_VIEW`) if any `Cell.prefetch[]` references an `ExternalView` or missing SQL view; verify `contracts/views/*.ts` `provider` is listed in `system.manifest.view_providers[]`.
- `sql-proof.core.ts`: hard-fail (`E_VERIFY_VIEW`) on any projection or `json_extract` touching an `s.opaque()` field.
- `ast-purity.core.ts`: allow `externalView` import only under `contracts/views/`; reject inside `cells/`.
- `verify-tail.wire.ts` + `verify-compile.wire.ts`: validate `ExternalViewSpec` (`sim_mock` matches `row` schema, zero `@secret` fields in `row` or `params`, `taint_policy` valid).
- `scenario-run.wire.ts`: serve `t.query("provider.view", ...)` offline from `contracts/views/*.ts` `sim_mock`.
- `diff-delta.core.ts`: include `view_providers` and `external_views` in `analyzeDeltaCore` (`authority_delta` / `change_class`).
- `cutover.wire.ts` + `apply.wire.ts`: execute cutover commit via `bundle.swap` IPC seam (injectable callback for tests) so `bundle_changed` emits atomically and reads quiesce during rebuild/rollback.

**Agent C Done When:** `tsc` + governance tests prove `ExternalViews` emitted separately in `contracts.d.ts`, `prefetch[]` rejects `ExternalViews`, SQL prover rejects `s.opaque()`, `verify` validates `contracts/views/*.ts` offline with zero spawned binaries, `sim_mock` runs in scenarios, and `bundle.swap` handles both forward and rollback cutovers.

---

## Agent D — Surface, Client, Multi-Call CLI, Build/Gates, Docs & Examples
**Exclusive write scope:** `packages/surface/**`, `packages/client/**`, `packages/cli/**`, `scripts/**`, `docs/**`, `examples/**`

### `packages/surface/`
- **Create** `assets-src/sdk/GUIDE.md` (~95 lines) + `assets-src/sdk/examples/minimal.cell.ts` (~60 lines: `partitioned` + `prefetch` + `transitions` + `upcast` + `golden: true`).
- `skill.core.ts`: replace full table dumps with the constant-size `<= 500`-token (`<= 2000B`) bootstrap card (zero Cell/View/Resource/Diagnostic tables; 1-line pointer to `.capcli/worktree/sdk/GUIDE.md`).
- `materialize.wire.ts`: copy `GUIDE.md` + `examples/minimal.cell.ts` into `.capcli/public/sdk/` and `.capcli/worktree/sdk/`.
- `surface-verify.wire.ts`: enforce `SKILL.md <= TOKEN_CAGE.SKILL_MD_TOKENS` (500 tokens / 2000B) + drift + compile/verify check of `sdk/examples/minimal.cell.ts`.
- `rights.core.ts`: recognize `view:journal`, `view:<provider>.<view>`, `outbox:claim:<res>`, `bundle:swap`.
- `query-sync.wire.ts` + `view-exec.wire.ts` + `sync-entity-policy.core.ts` + `verb-route.wire.ts`: route `<provider>.<view>` through `bus` `query.route` (never SQLite!); pass `min_commit_seq` when `read_after_write: true`; **compute `result_sha256` + `@dyffr` `ViewSig` in surface** (ignore provider hash); run `redactSecrets` + `assertNoVaultLeak` + L3 cage; propagate aggregate `taint`, `degraded`, `quarantined_count`, `stale_snapshot`.
- `caps-projection.core.ts` + `registry-projection.wire.ts`: include per-server `{ id, status, lag_commit_seq, quarantined_count, degraded }` in `status --caps`.
- `data.wire.ts`: support `data repair <provider>` via `bus` `repair` RPC (preserving `quarantine.ndjson`).
- `daemon-boot.wire.ts` + `daemon-runtime.wire.ts` + `daemon-control.wire.ts` + `up-command.wire.ts` + `store.wire.ts` + `permit-secret.wire.ts`: wire kernel `bus.wire.ts`, spawn/supervise `__svc io|view|gov|surface` + `instance.json` `servers[]` (`embedded` | `isolated`). Remove direct `vault.wire.ts` calls from `surface` — forward secret-set/reload to `io-server` over IPC.

### `packages/client/` + `packages/cli/`
- `client/src/cli-parse.core.ts` + `cli-help.core.ts`: accept `<provider>.<view>` on `query` and `<provider>` on `data repair` (no new verbs, no new flags).
- `client/src/format.core.ts`: display per-server `status`, `lag_commit_seq`, `quarantined`, `degraded` on `status --caps`.
- `cli/package.json` + `cli/src/bin.wire.ts` + `channel.wire.ts`: add `@capcli/io-server` + `@capcli/sql-view-server` deps (zero `@dyffr`); route hidden internal `capcli __svc io|view|gov|surface` multi-call sub-entrypoints (rejected from public help/verb contract).

### `scripts/`, `docs/`, `examples/`
- `scripts/build-packages.ts`: update 11-package topological order; copy `packages/surface/assets-src/sdk/{GUIDE.md,examples/minimal.cell.ts}` → `packages/surface/assets/sdk/`.
- `scripts/gate/`: extend `dyffr`/`cbor`/`blake3` zero-leak bans to `wire`, `io-server`, `sql-view-server`; enforce `packages/wire` zero `node:*`/`bun:*`; add CI check running `capcli verify` on `packages/surface/assets/sdk/examples/minimal.cell.ts`.
- Apply approved patches to `docs/{capcli.architecture.md,capcli.project-structure.md,capcli.demo.md}` (removing duplicate `### Threat Model (Two Isolation Zones)` line) and run `bun run scripts/gate/package-graph.ts` to regenerate `docs/package-graph.md`.
- Apply approved patches to `examples/escrow-system/{instance.json,contracts.d.ts,SKILL.md,e2e.sh}` and create `examples/knowledge-graph-ext/` (all files from Parts 1–3).
- Bring repo coverage gate `>= 0.90`.

**Agent D Done When:** `bun run scripts/build-packages.ts` builds `dist/capcli` cleanly; `scripts/gate/*` passes green; `docs/package-graph.md` shows 11 packages + 44 codes; `examples/escrow-system/e2e.sh` passes unchanged on `profile: "embedded"`; `examples/knowledge-graph-ext/e2e.sh` passes on `profile: "isolated"` (proving `min_commit_seq`, aggregate `untrusted` taint, `SIGKILL` fault isolation, `data repair graph` rebuild, `SKILL.md <= 2000B`).

---

## Integration Sync (After A–D Finish)
1. `bun run scripts/build-packages.ts`
2. `bun run scripts/gate/package-graph.ts` + all `scripts/gate/*`
3. `bun test --coverage` (`>= 0.90`)
4. `sh examples/escrow-system/e2e.sh`
5. `sh examples/knowledge-graph-ext/e2e.sh`
6. `capcli verify` on `packages/surface/assets/sdk/examples/minimal.cell.ts`
```



**Yes — architecturally solid, zero theater. Now ship it in 2 waves, not blindly in 1.**

### What It's All About (The 30-Second Core)
We turned an RFC that tried to bolt a leaky sidecar + premature `@capcli/ext-sdk` onto a monolith into a **real Plan 9 / BusyBox-style userspace microkernel** — zero kernel hacks, zero core domain bloat:

1. **Tiny kernel (`capcli-k`):** Owns only 4 indivisible things — `log` (`capcli.db` v3, split `tx_seq` vs **`commit_seq`**, full `post_state_zst` + `taint` + `bundle_changed`), `cap` (`permits`, one right grammar), `sched` (cold pure workers), and `bus` (one pull-only IPC protocol).
2. **Equal-citizen servers:** Default subsystems (`io-server`, `sql-view-server`, `gov-server`, `surface-server`) eject behind that **exact same IPC** inside one multi-call `dist/capcli` binary (`__svc io|view|gov|surface`). Key ownership splits cleanly under `profile: "isolated"` — `capcli-k` never touches `vault.key` or `bundle-signing.key`.
3. **Polyglot peers without poisoning core:** Rust graph/CRDT/search/OLAP engines implement ~150 LOC `@capcli/wire` (`log.snapshot` + `log.tail` → `high_water_commit_seq`, `E_CURSOR_EXPIRED`, `quarantine.ndjson` surviving rebuilds). Contracts live in signed **`contracts/views/<id>.ts`** (`ExternalViews`, banned from `Cell.prefetch[]`, offline `simMock` verified). Soft schemas use **`s.opaque()`** (banned from SQL/`view_fence`).
4. **Hardened agent UX:** `SKILL.md` shrinks from ~160 lines of table dumps to a constant **`<= 500` tokens** (`<= 2000B`), paired with version-locked `sdk/GUIDE.md` + CI-verified `examples/minimal.cell.ts`.
5. **Cut the junk:** Killed `s.json()`, `ext.batch` push, `ext.manifest` live IPC, `ext.transform`, `ext.ephemeral`, `-- @provider` SQL comments, and premature `@capcli/ext-sdk`.

---

### 3 Subtle Landmines Caught Before You Spawn Agents

1. **`surface` cannot scan vault literals if `io-server` owns `vault.key`.**
   Add one tiny RPC to `io-server`: **`vault.scan`** (`{ text } → { leaked: boolean, redacted?: string }`). `surface` sends text to `io-server` for literal leak scanning — plaintext vault keys never cross out of `io-server`. (Same for `permit secret-set`/`reload`.)
2. **Spawn Wave 1 → Wave 2, not blind 4-way parallel.**
   Run **Agent A first** (`protocol`, `runtime`, `sdk`, `wire`) and commit; then run **Agents B, C, D in parallel** against real compiled types. Blind 4-way parallel burns time reconciling subtle `exactOptionalPropertyTypes` drift.
3. **Honesty on `e2e.sh` `profile: "isolated"`.**
   `isolated` needs real OS separation (`bwrap`/`sandbox-exec`/separate UID/Windows restricted token). On CI runners lacking it, `prepareServerSpawn` **must** fail typed with `E_SANDBOX_UNAVAILABLE` — never silently fall back to same-UID hygiene and call it "isolated".

**Bottom line:** One extra `vault.scan` RPC closes the last secret-boundary seam. After that, Wave 1 (A) → Wave 2 (B + C + D) is clean, conflict-free, and genuinely microkernel-grade.

