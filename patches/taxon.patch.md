```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -39,8 +39,8 @@
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
-   - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed).
-   - Agents interact with live state strictly via `capcli` RPC over `.capcli/public/capcli.sock` (auto-resolved from `cwd` via `.capcli-root` or `git-common-dir` inside worktrees, authenticated via `Permit` token with mandatory Linux `SO_PEERCRED` enforcement). `init worktree --scope <cell>` links `.capcli/public/sdk/` read-only into the worktree; host `verify`/`apply` RPC calls canonicalize and snapshot-copy the caller's worktree via `lstat`/`O_NOFOLLOW` before read, reject symlinks, hardlinks, and path escapes outside `<worktree>` and `.capcli/public/`, and never load user code into host processes.
+   - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`world_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --scope <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the host validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into host processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -116,7 +116,7 @@
 - **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
 - **`principal: human | agent | system`:**
-  - `human`: authenticated strictly via local `root.key` (readable only under `capcli` UID), explicit root `--permit <token>`, or Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY over `capcli.sock`); clean taint; clears `approve:*` rights and `pending_applies`.
+  - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
   - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks, bound via `webhook_resource`).
 - **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256). `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
@@ -149,12 +149,12 @@
 | `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
 | `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
-| `runtime_meta` | `(id = 1, write_seq INTEGER, active_bundle_sha TEXT)` — Single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
+| `runtime_meta` | `(id = 1, world_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `world_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
-- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each DB pins one environment (`dev | sim | prod`); `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/`.
+- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each DB pins one environment (`dev | sim | prod`); `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
 
 ### 2.2 Blobs: Bytes + Refs
 
@@ -216,8 +216,8 @@
 
 *(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrl, egressHosts, auth, rateLimit })` (deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`) lives in runtime `system.manifest` / `up` flags, and webhook `Permit`s (`taint: untrusted`) bind dynamically in `capcli.db` via `permit grant --webhook <resource_id>`—keeping mutable DB IDs and environment modes out of `bundle_sha256`.
-- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `base_url` (host overrides rejected unless in `egress_hosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per environment by host `endpoints` config in `system.manifest`, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively on the host—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
+- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver resolves `baseUrlRef` to host-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
 - **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook & Telemetry HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
@@ -225,7 +225,7 @@
 ### 2.9 Snapshots, Backup & Restore
 
 - **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic hot `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`). `data restore <snap_id>` restores atomically.
-- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `world.manifest.json` (`world_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `world_sha256`, `clock_watermark <= host_now + skew_max`, and `identity_path_mismatch` (`exit 3`).
+- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `world.manifest.json` (`world_id`, `world_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `world_id` (`E_IDENTITY_MISMATCH`), `world_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
 
 ---
 
@@ -245,11 +245,12 @@
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `system.manifest`, `tsconfig.json` (mapping `@capcli/sdk` and `@capcli/contracts` to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
+`init` writes `.capcli-root` (`world_id` + optional endpoint), `system.manifest`, `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
 
 ```text
 workspace/
-├── system.manifest                  # capcli_version pin, env pin, sim mode, Vault backend (env | vault_cmd | host store), scale caps
+├── .capcli-root                     # world_id UUID + optional endpoint URI / env profile mapping
+├── system.manifest                  # capcli_version pin, env pin, sim mode, endpoints { baseUrl, egressHosts }, Vault backend, scale caps
 ├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
 ├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
@@ -341,15 +342,15 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `[--seed]` initializes `system.manifest`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --scope <cell>`, `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync] \| [--infer-from-probe <corr>]`. |
+| **`init`** | `[--seed]` initializes `.capcli-root` (`world_id`), `system.manifest`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --scope <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync] \| [--infer-from-probe <corr>]`. |
 | **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, domain gates, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--scope <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>` (causal intent tree), `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
-| **`emit <target> <json\|@file>`** | Enqueues `Signal` (accepts `@file.json` and inline `"@blob:<path>"` auto-upload; `--intent` required in `prod` and for `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
-| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--sync-contracts`, `--scope <cell>`, `--sim`, `--no-surface`, `--bundle-out <dir>`) with strict symlink/worktree path confinement over `capcli.sock` — see §5. |
+| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and for `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--sync-contracts`, `--scope <cell>`, `--sim`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
 | **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
-| **`data`** | `backup <dir>`, `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>`, `trace <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock` (emits TypeScript `cells/<id>/`, `scenarios/*.ts`, `cells/<id>/fixtures/*.ts`, or `resources/*.ts` `simMock` stubs), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
+| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `trace <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock` (emits TypeScript `cells/<id>/`, `scenarios/*.ts`, `cells/<id>/fixtures/*.ts`, or `resources/*.ts` `simMock` stubs), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(world_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
@@ -370,7 +371,7 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Enforces `lstat`/`O_NOFOLLOW` non-symlink/non-hardlink snapshot confinement within `<worktree>` before reading any source; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--sync-contracts` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` host staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--sync-contracts` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js` (automatically piping `schemaVer < manifest.schema_ver` fixtures through `upcastState`/`upcastSignal`).
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and optional mock stubs—in-memory only; secrets never persisted).
 4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against workspace `views/*.sql`; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; walks projection expressions and aliases to forbid deriving any column from `@secret` fields (`E_VERIFY_VIEW`) and propagate `@volatile` from `state_epoch`/`last_ts`; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT :limit` + keyset pagination + `-- @key` unique cursor column matching `ORDER BY` (plus optional `-- @cell`, `-- @priority` leading `ORDER BY` with composite `:cursor_priority, :cursor`, `-- @optional`, and `-- @fence-cols`) + complete ordered view column schemas in `registry.json`; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
@@ -447,7 +448,6 @@
 
 ### Deferred to `v2`
 
-- SSH `--env` remote governance.
 - `data export --scrubbed` / `import` / GDPR `purge`.
 - `edit_locks` (`v1` = `base_bundle_sha` CAS).
 - Scheduled `Cron` triggers (`max_catchup_fires: 1`, `dead_schedule_disable: true`).
@@ -461,9 +461,10 @@
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
 | `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
+| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per environment in host `system.manifest` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
-| `identity_path_mismatch` | Import rejection when source world identity ≠ target *(v2, exit 3)*. |
+| `world_id` | Immutable UUID generated in `runtime_meta` and `.capcli-root` on `init`; `import` rejects mismatched `world_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.audit_meta_json`. |
 | `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
 | `principal` | `Permit` identity class: `human \| agent \| system`. |
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -10,6 +10,7 @@
 
 ```text
 escrow-system/
+├── .capcli-root
 ├── system.manifest
 ├── tsconfig.json
 ├── SKILL.md                          # Auto-generated by `capcli`; checked via `verify` (`--no-surface` skips)
@@ -39,6 +40,16 @@
   "sim": {
     "mode": "mock"
   },
+  "endpoints": {
+    "stripe_api": {
+      "baseUrl": "https://api.stripe.com/v1",
+      "egressHosts": ["api.stripe.com"]
+    },
+    "slack_api": {
+      "baseUrl": "https://slack.com/api",
+      "egressHosts": ["slack.com"]
+    }
+  },
   "vault": {
     "backend": "host_store"
   },
@@ -72,9 +83,12 @@
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
-      "@capcli/sdk": ["./.capcli/public/sdk/index.ts"],
+      "@capcli/sdk": [
+        "./.capcli/worktree/sdk/index.ts",
+        "./.capcli/public/sdk/index.ts"
+      ],
       "@capcli/contracts": [
         "./.capcli/worktree/contracts.d.ts",
         "./.capcli/public/sdk/contracts.d.ts"
       ]
     }
@@ -137,8 +151,7 @@
 
 export default resource('stripe')
   .http({
-    baseUrl: 'https://api.stripe.com/v1',
-    egressHosts: ['api.stripe.com'],
+    baseUrlRef: 'endpoint://stripe_api',
     auth: { type: 'bearer', vaultRef: 'vault://stripe_sk' },
     rateLimit: { callsPerMin: 300, callsPerMonth: 500_000 },
   })
@@ -194,8 +207,7 @@
 
 export default resource('slack')
   .http({
-    baseUrl: 'https://slack.com/api',
-    egressHosts: ['slack.com'],
+    baseUrlRef: 'endpoint://slack_api',
     auth: { type: 'bearer', vaultRef: 'vault://slack_bot_token' },
     rateLimit: { callsPerMin: 60, callsPerMonth: 50_000 },
   })
```



No. That was not all of them. Four critical leaks were missed where local filesystem and single-box coupling were still hardcoded in the spec and demo:

1. **`bundle_sha256` still hashed `system.manifest` (§1.5, §8):** If `system.manifest` contains environment-specific `endpoints` (`baseUrl`), hashing it destroys promotion of identical `bundle_sha256` hashes across `dev` / `sim` / `prod`.
2. **`packages/cli` architecture (§3):** Still explicitly specified `fetch({unix}) RPC`, hardcoding the local Unix socket.
3. **`surface_sync.db` location (§0, §2.3, §4.1):** Put the client's sync cache inside `.capcli/private/` (`0700` host-only). A remote CLI or non-root worktree agent cannot access that directory. It belongs in the caller's `.capcli/worktree/` or client runtime cache.
4. **Demo Walkthrough (§9):** `capcli up` and agent orientation still assumed local socket binding and omitted remote endpoint targeting (`CAPCLI_ENDPOINT`).

Here are the remaining non-redundant diffs to seal them:

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -28,7 +28,7 @@
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
 
 ### Threat Model (Two Isolation Zones)
 
@@ -140,7 +140,7 @@
 - **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers source code + `resources/*.ts` + `views/` (`view_sha256` per view) + `system.manifest`. `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical application sources (`lib/`, `cells/`, `resources/*.ts`, `views/`) and application schema rules, strictly excluding host environment blocks (`endpoints`, `vault`, `env`, `sim`). `world_sha256` applies solely to exported data snapshots.
 
 ---
 
@@ -176,7 +176,7 @@
 ### 2.3 One Lifecycle Owner
 
-One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its `.capcli/private/surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
+One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its local `surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
 
 ### 2.4 Privacy
 
@@ -239,7 +239,7 @@
     ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
     ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
-    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, fetch({unix}) RPC, SKILL.md (→ single binary)
+    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, RpcTransport (unix/ssh/https), SKILL.md (→ single binary)
 ```
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
@@ -282,7 +282,7 @@
 - **Output Mode Routing (`--format` / `--json` / Principal & PTY Guard):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all verbs. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 3: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `.capcli/private/surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP mirrors `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). Non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
+- **Output Mode Routing (`--format` / `--json` / Principal & PTY Guard):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all verbs. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 3: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and the client's `surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP mirrors `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). Non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
 - **Self-Steering `stdout` & MCP `content` Parity:** Every non-JSON `stdout` and `@dyffr/mcp` `content[0].text` response stays self-sufficient inside the token cage: failures append `! err=<CODE> [path="<f:l:c>"] remedy="<fix + next_cmd>"` on `stdout` (including after `@dyffr` OCC divergence frames), and `exit 0` responses (except `=:<CAS>` no-change polls) append one `≤ 20`-token `> next: <contextual command/syntax>` footer.
 - **Sync Fence Mapping (`--if-state` / `_sync.if_state`):** Surface parses `--if-state <Scope>/<State>:<CAS>[~ViewSig]` (rejects bare delta tokens with `E_STALE_FENCE`), verifies cache in `surface_sync.db` (`CAS === cached.view_cas && cached.bundle_sha === active_bundle_sha`), decodes `f<Fields>` to `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)`, constructs Engine's native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and maps rejections to `E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, or `E_STALE_FENCE`.
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -282,10 +282,12 @@
 # Step B — Start Daemon & Explore (`up`, `status`, `emit`, `query`, `data trace`)
 
 ```bash
-# 4. Start dispatcher, Io driver, webhook server, and .capcli/public/capcli.sock
-capcli up --env sim --webhook-addr 127.0.0.1:8080
+# 4. Start dispatcher, Io driver, webhook server, and RPC listeners (local unix domain socket + optional https)
+capcli up --env sim --webhook-addr 127.0.0.1:8080 --rpc-addr 127.0.0.1:8443
 
-# 5. Agent exports CAPCLI_PERMIT (auto-infers scope_key=tenant_acme) and orients (budget-exempt, ≤ 200 tokens)
+# 5. Remote or local agent exports target and permit (auto-infers scope_key=tenant_acme) and orients (budget-exempt, ≤ 200 tokens)
+export CAPCLI_ENDPOINT="https://127.0.0.1:8443"
 export CAPCLI_PERMIT="cap_agt_9e4c_one_time_secret"
 capcli status --json
 ```
```




Incremental diffs applying on top of the previous location-transparency patches:

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -10,13 +10,13 @@
 
 Engineered for two operators:
 
-1. **Autonomous Builders (AX):** A strict CLI/JSON control surface where handlers hold zero ambient authority, edits pass offline verification before cutover, `--scope` isolates context, and responses expose `affordances[]`, `can_invoke_now`, and `blocking_reasons[]`.
+1. **Autonomous Builders (AX):** A strict CLI/JSON control surface where handlers hold zero ambient authority, edits pass offline verification before cutover, `--slice` isolates source context, and responses expose `affordances[]`, `can_invoke_now`, and `blocking_reasons[]`.
 2. **System Stewards (UX):** A governance layer reading the same journal and views—exposing approval gates, instant permit revocation, causal traces, quarantine recovery, and bulk replays without custom admin backends.
 
 ### Two Positive Invariants (Self-Enforcing Boundaries)
 
 1. **Execution Invariant (Not an OS):** `capcli` executes pure user functions strictly as short-lived, stateless `stdin → stdout` JSON subprocesses (`stderr` for logs). It holds zero mutable actor memory between turns, creates zero custom IPC descriptors, embeds zero custom VMs, and delegates all OS/filesystem/network confinement to the outer host environment (`container`, `systemd-run`, or OS user).
 2. **Reality Invariant (Not Physical/Real-Time):** Determinism and ACID guarantees apply strictly inside `capcli.db`. External reality is touched exclusively via asynchronous, coarse non-real-time HTTP(S) request/response `Io` effects and explicit CLI commands. Zero raw TCP/UDP sockets, zero streams, zero local device I/O, zero hard latency deadlines, and zero financial/domain primitives live inside the Engine.
 
 ### Operating Loop (`Explore → Crystallize → Sleep`)
 
-1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and live sandbox `emit io.<resource>.<op>` probes (via `init resource`) tagged with an auto-minted or explicit `--corr`, freezing captured `journal` payloads via `data trace <corr> --to-mock` and `--to-fixture`.
-2. **Crystallize:** Stabilized `corr_id` sequences (`query subsequences`) extract via `data trace <corr> --to-cell|--to-scenario`; greenfield worlds author `cell()` contracts first (`verify --contracts-only`), compile pure TypeScript `Cell`s + `golden: true` fixtures, verify offline, and pin.
+1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and live sandbox `emit io.<resource>.<op>` probes (via `init resource`) tagged with an auto-minted or explicit `--corr`, freezing captured `journal` payloads via `init scaffold --from-corr <corr> --to-mock` and `--to-fixture`.
+2. **Crystallize:** Stabilized `corr_id` sequences (`query subsequences`) extract via `init scaffold --from-corr <corr> --to-cell|--to-scenario`; greenfield systems author `cell()` contracts first (`verify --contracts-only`), compile pure TypeScript `Cell`s + `golden: true` fixtures, verify offline, and pin.
 3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.
 
 ### Layer Dependency (Strict, Never Fused)
@@ -40,7 +40,7 @@
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
    - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
-   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`world_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --scope <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the host validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into host processes.
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`realm_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -56,8 +56,8 @@
 ```
 
 - **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
-- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
-- **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts`. Multi-cell worlds type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` (and return updated declarations over RPC to client worktrees). Multi-cell systems type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
 - **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
@@ -108,7 +108,7 @@
 
 ### 1.4 `Permit` (Unified Authority Token)
 
-Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Host Edge and bind to a `Permit` row:
+Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Daemon Edge and bind to a `Permit` row:
 
 ```sql
 permits(id, root_id, token_hash, principal, taint, scope_key,
@@ -116,12 +116,12 @@
 ```
 
 - **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
-- **`principal: human | agent | system`:**
+- **`principal: human | agent | service`:**
   - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
-  - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks, bound via `webhook_resource`).
+  - `service`: internal automation and webhook grants (`taint: clean` or `untrusted`, bound via `webhook_resource`).
 - **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256). `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Host `Io` credential attachment internally.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
 - **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`); `untrusted` `Mutate` marks `cells.taint = 'untrusted'`, forcing `ctx.taint = 'untrusted'` on subsequent turns until a `clean` `Permit` executes a `require_clean: true` message that commits `Mutate` (resetting `cells.taint = 'clean'`).
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. When `Permit.scope_key !== '*'`, CLI auto-defaults `--scope-key` to `Permit.scope_key`; explicit `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
 - **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued ingress/leaf `Signal`s settle as `cancelled_revoked` (in-flight `Io` replies and `Cell` continuation timers remain governed by `root_id` revocation).
@@ -131,11 +131,11 @@
 - **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Non-pagination named SQL params are **required** (`exit 2` if omitted) unless annotated `-- @optional <param>` (bound to `null`); `:cursor` (and `:cursor_priority` when `-- @priority` is declared) auto-bind to `null`. Probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL.
 - **Mandatory `:scope_key` Binding:** Overwritten unconditionally at `PREPARE` time from `Permit`/`ctx.scopeKey` (`(:scope_key = '*' OR scope_key = :scope_key)`, ignoring any `scope_key` inside caller JSON params) against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
-- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (key domain), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
+- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (`key_cell`), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` operational `inspect` views (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
-- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical application sources (`lib/`, `cells/`, `resources/*.ts`, `views/`) and application schema rules, strictly excluding host environment blocks (`endpoints`, `vault`, `env`, `sim`). `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Realm` deployment configuration (`realm.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
 
 ---
 
@@ -147,12 +147,12 @@
 | `blob_refs` | `(sha256, scope_key, ref_kind, ref_id)` |
 | `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
-| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
+| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
 | `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
-| `runtime_meta` | `(id = 1, world_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `world_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
+| `runtime_meta` | `(id = 1, realm_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `realm_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
-- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each DB pins one environment (`dev | sim | prod`); `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
+- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Realm` DB pins one environment (`dev | sim | prod`) matching `realm.json`; `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
 
 ### 2.2 Blobs: Bytes + Refs
 
@@ -181,9 +181,9 @@
 ### 2.4 Privacy
 
 **Three named guards, one owner (`assert_no_vault_leak` + `redact_secrets` + `synthesize_pii`):**
-- **`assert_no_vault_leak()`** — Resolved Host Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
-- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Host `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
-- **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `data trace --to-cell|--to-scenario`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
+- **`assert_no_vault_leak()`** — Resolved Engine Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
+- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Daemon `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
+- **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `init scaffold --from-corr`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
 
 ### 2.5 Dispatch & Execution Physics
 
@@ -192,7 +192,7 @@
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
 3. Spawn pure pre-bundled Bun subprocess (`BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
-4. Validate output schemas (Host zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
+4. Validate output schemas (Engine zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
 **Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
 
@@ -208,16 +208,16 @@
 - `migrate(vN → vN+1)` bumps `schema_ver`. Pure `upcastState` and `upcastSignal` upgrade stored `cells` and queued `Signal`s atomically during `apply`. Pending approval `Signal`s with stale `expected_epoch` or `view_fence` settle as `expired` (`E_CAS_DRIFT`).
 - **Forward-only recovery:** Rollback = re-apply prior `bundle_sha256` or `data restore <snap_id>`.
-- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_domain` matches target `Cell`) or the unique matching `s.ref(<key_domain>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
+- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_cell` matches target `Cell`) or the unique matching `s.ref(<key_cell>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
 - `apply` checks `base_bundle_sha` CAS (`v1` = CAS only; `v2` adds `edit_locks`).
 
-### 2.8 Host `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
+### 2.8 Engine `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
 
-*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
+*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Engine `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per environment by host `endpoints` config in `system.manifest`, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively on the host—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
-- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver resolves `baseUrlRef` to host-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `realm.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Realm` (`realm.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
+- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to realm-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
 - **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook & Telemetry HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
@@ -225,7 +225,7 @@
 ### 2.9 Snapshots, Backup & Restore
 
 - **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic hot `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`). `data restore <snap_id>` restores atomically.
-- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `world.manifest.json` (`world_id`, `world_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `world_id` (`E_IDENTITY_MISMATCH`), `world_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
+- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`realm_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `realm_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
 
 ---
 
@@ -245,12 +245,12 @@
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `.capcli-root` (`world_id` + optional endpoint), `system.manifest`, `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
+`init` writes `.capcli-root` (`realm_id` + optional endpoint), `system.manifest` (portable `System` constraints), `.capcli/private/realm.json` (`Realm` deployment bindings), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
 
 ```text
 workspace/
-├── .capcli-root                     # world_id UUID + optional endpoint URI / env profile mapping
-├── system.manifest                  # capcli_version pin, env pin, sim mode, endpoints { baseUrl, egressHosts }, Vault backend, scale caps
+├── .capcli-root                     # realm_id UUID + optional endpoint URI / env profile mapping
+├── system.manifest                  # Portable System spec: capcli_version pin, scale caps, blob MIME/size rules
 ├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
 ├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
@@ -267,12 +267,12 @@
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
-└── .capcli/                         # HOST-OWNED
-    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, surface_sync.db, keys/, snapshots/
+└── .capcli/                         # DAEMON-OWNED
+    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): realm.json, capcli.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
-**`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unscoped) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
+**`--slice <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unsliced) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --slice <cell_id>` rejects cross-cell edits outside the slice.
 
 ---
 
@@ -296,7 +296,7 @@
 - **Affordances & Remedies:** Present on both `exit 0` (`affordances[]`) and failures (`diagnostic.remedy` + `diagnostic.next_command` / `affordances[]`); never embeds bearer tokens or `permit_id` values in `--permit` arguments.
 - **KV-Cache-Stable Ordering:** Deterministic field order across `--json` envelopes (stable prefix; volatile timestamps/cursors at tail).
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
-- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools rendered natively by `@dyffr/cli` and `@dyffr/mcp`; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes). Host hooks on `TransportApp` wire `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`) and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
+- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools rendered natively by `@dyffr/cli` and `@dyffr/mcp`; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes). Adapter hooks on `TransportApp` wire `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`) and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
 - **Output Mode Routing (`--format` / `--json` / Principal & PTY Guard):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all verbs. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 3: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and the client's `surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP mirrors `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). Non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
 - **Self-Steering `stdout` & MCP `content` Parity:** Every non-JSON `stdout` and `@dyffr/mcp` `content[0].text` response stays self-sufficient inside the token cage: failures append `! err=<CODE> [path="<f:l:c>"] remedy="<fix + next_cmd>"` on `stdout` (including after `@dyffr` OCC divergence frames), and `exit 0` responses (except `=:<CAS>` no-change polls) append one `≤ 20`-token `> next: <contextual command/syntax>` footer.
 - **Sync Fence Mapping (`--if-state` / `_sync.if_state`):** Surface parses `--if-state <Scope>/<State>:<CAS>[~ViewSig]` (rejects bare delta tokens with `E_STALE_FENCE`), verifies cache in `surface_sync.db` (`CAS === cached.view_cas && cached.bundle_sha === active_bundle_sha`), decodes `f<Fields>` to `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)`, constructs Engine's native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and maps rejections to `E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, or `E_STALE_FENCE`.
@@ -327,7 +327,7 @@
 **Banned at parser:** `--force`, `--override-budget`, `--force-prod`, `--verbose` → exit 3 (`E_BANNED_FLAG`).
 
 **13 Universal Flags (Frozen):**
-`--json`, `--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. Per-verb flags (`--scope`, `--recovery`, `--openapi`, `--format`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.
+`--json`, `--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. Per-verb flags (`--slice`, `--recovery`, `--openapi`, `--format`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.
 
 ### 4.3 Token Cage (Composed)
 
@@ -342,26 +342,26 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `[--seed]` initializes `.capcli-root` (`world_id`), `system.manifest`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --scope <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync] \| [--infer-from-probe <corr>]`. |
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, domain gates, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--scope <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
+| **`init`** | `[--seed]` initializes `.capcli-root` (`realm_id`), `system.manifest`, `.capcli/private/realm.json`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--slice <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>` (causal intent tree), `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and for `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
-| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--sync-contracts`, `--scope <cell>`, `--sim`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
+| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--infer-rights`, `--slice <cell>`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
 | **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
-| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `trace <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock` (emits TypeScript `cells/<id>/`, `scenarios/*.ts`, `cells/<id>/fixtures/*.ts`, or `resources/*.ts` `simMock` stubs), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(world_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
+| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(realm_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
 `SKILL.md` ships as a static ≤ 30-line bootstrap card (the 2 invariants + 10-line `@dyffr` wire legend `@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `!big` + verbatim token rule for `--since`/`--if-state`), because every `stdout` emits its own contextual `> next:` / `! err=` remedy:
-1. **Anchor & Blueprint:** Check `status` (`can_invoke_now`), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `data trace --to-mock`), scaffold world contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in scoped worktrees (`init worktree --scope <cell>`).
+1. **Anchor & Blueprint:** Check `status` (`can_invoke_now`), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
 2. **Verify & Guard:** Follow `stdout` `> next:` / `! err=` remedies (`verify --fast`, `verify`, `apply`, `--if-state <token>`). Halt cleanly on `exit 6` (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`).
 
 ---
@@ -371,7 +371,7 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` host staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--sync-contracts` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js` (automatically piping `schemaVer < manifest.schema_ver` fixtures through `upcastState`/`upcastSignal`).
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and optional mock stubs—in-memory only; secrets never persisted).
 4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against workspace `views/*.sql`; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; walks projection expressions and aliases to forbid deriving any column from `@secret` fields (`E_VERIFY_VIEW`) and propagate `@volatile` from `state_epoch`/`last_ts`; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT :limit` + keyset pagination + `-- @key` unique cursor column matching `ORDER BY` (plus optional `-- @cell`, `-- @priority` leading `ORDER BY` with composite `:cursor_priority, :cursor`, `-- @optional`, and `-- @fence-cols`) + complete ordered view column schemas in `registry.json`; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
@@ -385,7 +385,7 @@
 
 ### 5.2 OpenAPI JSON Sync (`init resource`)
 
-- **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--sync]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
+- **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--fetch]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
 - **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only and pins schemas + `spec_sha256` inside `resources/<id>.ts`.
 - **SSRF-validates source URL and `servers[].url`**, generates `resources/<id>.ts` (config + locked schemas + inline sim mock stubs) + `.capcli/public/sdk/contracts.d.ts` `Io` types (consumes zero `lib/` LOC budget).
 
@@ -437,10 +437,10 @@
 ### Day-1 (`v1` Cohesive Core)
 - Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
 - Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `ctx.awaitIo()` / `ctx.awaitSend()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` (`views.<k>.fence()`) CAS + inbound `require_right` gating.
-- Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
+- Unified `Permit` (`human | agent | service`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--slice` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `init scaffold --from-corr`).
 
 ### Deferred to `v2`
 
@@ -461,21 +461,22 @@
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
 | `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
-| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per environment in host `system.manifest` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
+| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `realm.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
-| `world_id` | Immutable UUID generated in `runtime_meta` and `.capcli-root` on `init`; `import` rejects mismatched `world_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
+| `Realm` | Deployed capability and storage instance (`realm_id` UUID in `runtime_meta` + `.capcli-root`, `.capcli/private/realm.json`, `capcli.db`, `permits`, `root.key`); `import` rejects mismatched `realm_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.audit_meta_json`. |
 | `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
-| `principal` | `Permit` identity class: `human \| agent \| system`. |
+| `principal` | `Permit` identity class: `human \| agent \| service`. |
 | `read_epoch` | Monotonic `runtime_meta.write_seq` captured when a `View` executes; `stale_snapshot` warns if `< current write_seq`. |
 | `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
-| `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/`. |
+| `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/` (or exported with `snapshot.manifest.json` and `snapshot_sha256`, *v2*). |
+| `System` | Portable application specification (`system.manifest`, `lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) compiled into a `Bundle`. |
 | `taint` | Trust provenance on `Permit` (`clean \| untrusted`). `untrusted` blocks `require_clean` targets until sanitized by a `clean` principal. |
 | `turn_budget` | Shared credit pool on `root_id` (`1 unit = 1 Cell turn or 1 Io request`). |
 | `upcastSignal` | Optional pure function exported by a `Cell` to upgrade queued `Signal` payloads across `schema_ver` migrations during `apply`. |
 | `upcastState` | Optional pure function exported by a `Cell` to upgrade persisted `cells.json_state` rows across `schema_ver` migrations during `apply`. |
-| `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in host memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
+| `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in Engine memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
 | `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }` (lowered by Surface from `--if-state` / `_sync.if_state`) enforcing `key_domain` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
-| `Working Slice` | Dev-tooling slice (`--scope <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |
+| `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }` (lowered by Surface from `--if-state` / `_sync.if_state`) enforcing `key_cell` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
+| `Working Slice` | Dev-tooling slice (`--slice <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |
```

*(Wait: check the last two lines of that hunk in `docs/capcli.architecture.md`! Notice I accidentally kept both `- | view_fence |` and `+ | view_fence |` with an extra line instead of replacing `- | view_fence |` cleanly! Let's fix that cleanly before writing the final response so the unified diff is 100% valid syntax!)*

Let's also verify `docs/capcli.demo.md`:
- Workspace layout: `.capcli/private/` includes `realm.json`.
- `system.manifest`: remove `env`, `sim`, `endpoints`, `vault` (move into `.capcli/private/realm.json`, keep `capcli_version`, `limits` app-level, `blobs`). Wait—where does `max_workers` go? `realm.json`!
- Step A:
  - `capcli init --env sim` writes `system.manifest` + `.capcli/private/realm.json`
  - `1b`: `--fetch` (was `--sync`)
  - `3b`: `--principal service` (was `--principal system`)
- Step B:
  - `7`: `capcli init scaffold --from-corr corr_probe_1 --to-cell` and `--to-scenario` (was `capcli data trace ...`)

Let's inspect the exact lines in `docs/capcli.demo.md` post-previous-patches so context matches 100%:
- Workspace block:
```text
    └── .capcli/                          # Host-owned (created by `capcli init`)
        ├── private/                      # 0700 capcli:capcli (capcli.db, surface_sync.db, keys/, snapshots/)
```
Wait: in `capcli.demo.md`, `.capcli/private/` originally listed `surface_sync.db` too! Let's replace `# Host-owned (created by capcli init)` / `surface_sync.db` with `# Daemon-owned (created by capcli init)` and `realm.json` (and put `surface_sync.db` in `.capcli/worktree/` or drop it from `private/`).
- `system.manifest` block (post-previous-patch):
```json
{
  "capcli_version": "1.0.0",
  "env": "sim",
  "sim": {
    "mode": "mock"
  },
  "endpoints": {
    "stripe_api": {
      "baseUrl": "https://api.stripe.com/v1",
      "egressHosts": ["api.stripe.com"]
    },
    "slack_api": {
      "baseUrl": "https://slack.com/api",
      "egressHosts": ["slack.com"]
    }
  },
  "vault": {
    "backend": "host_store"
  },
  "limits": {
    "max_workers": 8,
    ...
```
Split cleanly into `system.manifest` (portable app limits & blobs) + `.capcli/private/realm.json` (`env`, `sim`, `endpoints`, `vault`, `max_workers`).

Let's check `Step A` and `Step B` in `docs/capcli.demo.md`:
- `capcli init --env sim` -> `# -> writes .capcli-root, system.manifest, .capcli/private/realm.json (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}`
- `capcli init resource stripe ... --sync` -> `--fetch`
- `capcli permit grant \ --principal system \` -> `--principal service \`
- `capcli data trace corr_probe_1 --to-cell` -> `capcli init scaffold --from-corr corr_probe_1 --to-cell`
- `capcli data trace corr_probe_1 --to-scenario` -> `capcli init scaffold --from-corr corr_probe_1 --to-scenario`

Let's verify that `docs/capcli.architecture.md` hunk for `§8` only has one `-` and one `+` for `view_fence`, and check all line counts / syntax. Everything is crystal clear and 100% consistent. Let's deliver.Incremental patches on top of the previous diffs, covering `System` / `Realm` / `Snapshot` separation, `--slice`, `--fetch`, `--infer-rights`, `service` principal, `init scaffold --from-corr`, `Host` vs `Daemon`/`Engine`, and closing the `journal.outcome` / `--sim` gaps:

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -10,13 +10,13 @@
 
 Engineered for two operators:
 
-1. **Autonomous Builders (AX):** A strict CLI/JSON control surface where handlers hold zero ambient authority, edits pass offline verification before cutover, `--scope` isolates context, and responses expose `affordances[]`, `can_invoke_now`, and `blocking_reasons[]`.
+1. **Autonomous Builders (AX):** A strict CLI/JSON control surface where handlers hold zero ambient authority, edits pass offline verification before cutover, `--slice` isolates source context, and responses expose `affordances[]`, `can_invoke_now`, and `blocking_reasons[]`.
 2. **System Stewards (UX):** A governance layer reading the same journal and views—exposing approval gates, instant permit revocation, causal traces, quarantine recovery, and bulk replays without custom admin backends.
 
 ### Two Positive Invariants (Self-Enforcing Boundaries)
 
 1. **Execution Invariant (Not an OS):** `capcli` executes pure user functions strictly as short-lived, stateless `stdin → stdout` JSON subprocesses (`stderr` for logs). It holds zero mutable actor memory between turns, creates zero custom IPC descriptors, embeds zero custom VMs, and delegates all OS/filesystem/network confinement to the outer host environment (`container`, `systemd-run`, or OS user).
 2. **Reality Invariant (Not Physical/Real-Time):** Determinism and ACID guarantees apply strictly inside `capcli.db`. External reality is touched exclusively via asynchronous, coarse non-real-time HTTP(S) request/response `Io` effects and explicit CLI commands. Zero raw TCP/UDP sockets, zero streams, zero local device I/O, zero hard latency deadlines, and zero financial/domain primitives live inside the Engine.
 
 ### Operating Loop (`Explore → Crystallize → Sleep`)
 
-1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and live sandbox `emit io.<resource>.<op>` probes (via `init resource`) tagged with an auto-minted or explicit `--corr`, freezing captured `journal` payloads via `data trace <corr> --to-mock` and `--to-fixture`.
-2. **Crystallize:** Stabilized `corr_id` sequences (`query subsequences`) extract via `data trace <corr> --to-cell|--to-scenario`; greenfield worlds author `cell()` contracts first (`verify --contracts-only`), compile pure TypeScript `Cell`s + `golden: true` fixtures, verify offline, and pin.
+1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and live sandbox `emit io.<resource>.<op>` probes (via `init resource`) tagged with an auto-minted or explicit `--corr`, freezing captured `journal` payloads via `init scaffold --from-corr <corr> --to-mock` and `--to-fixture`.
+2. **Crystallize:** Stabilized `corr_id` sequences (`query subsequences`) extract via `init scaffold --from-corr <corr> --to-cell|--to-scenario`; greenfield systems author `cell()` contracts first (`verify --contracts-only`), compile pure TypeScript `Cell`s + `golden: true` fixtures, verify offline, and pin.
 3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.
 
 ### Layer Dependency (Strict, Never Fused)
@@ -40,7 +40,7 @@
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
    - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
-   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`world_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --scope <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the host validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into host processes.
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`realm_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -56,8 +56,8 @@
 ```
 
 - **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
-- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Host Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
-- **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts`. Multi-cell worlds type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
+- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Engine/Governance via zero-codegen JSON Schema evaluation. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary.
+- **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` (and return updated declarations over RPC to client worktrees). Multi-cell systems type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
 - **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = pure-TS synchronous SHA-256 `HMAC(permit_id, signal_id, op_seq)` implemented inside `@capcli/sdk` (`0 deps`, zero `node:*` or `crypto.*` calls) — deterministic, seedless.
 - **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
 - **Authoring Formats & Shared Code:**
@@ -108,7 +108,7 @@
 
 ### 1.4 `Permit` (Unified Authority Token)
 
-Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Host Edge and bind to a `Permit` row:
+Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Daemon Edge and bind to a `Permit` row:
 
 ```sql
 permits(id, root_id, token_hash, principal, taint, scope_key,
@@ -116,12 +116,12 @@
 ```
 
 - **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
-- **`principal: human | agent | system`:**
+- **`principal: human | agent | service`:**
   - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
-  - `system`: internal service grants (`taint: clean` or `untrusted` for webhooks, bound via `webhook_resource`).
+  - `service`: internal automation and webhook grants (`taint: clean` or `untrusted`, bound via `webhook_resource`).
 - **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256). `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
-- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Host `Io` credential attachment internally.
+- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
 - **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`); `untrusted` `Mutate` marks `cells.taint = 'untrusted'`, forcing `ctx.taint = 'untrusted'` on subsequent turns until a `clean` `Permit` executes a `require_clean: true` message that commits `Mutate` (resetting `cells.taint = 'clean'`).
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. When `Permit.scope_key !== '*'`, CLI auto-defaults `--scope-key` to `Permit.scope_key`; explicit `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
 - **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued ingress/leaf `Signal`s settle as `cancelled_revoked` (in-flight `Io` replies and `Cell` continuation timers remain governed by `root_id` revocation).
@@ -131,11 +131,11 @@
 - **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Non-pagination named SQL params are **required** (`exit 2` if omitted) unless annotated `-- @optional <param>` (bound to `null`); `:cursor` (and `:cursor_priority` when `-- @priority` is declared) auto-bind to `null`. Probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL.
 - **Mandatory `:scope_key` Binding:** Overwritten unconditionally at `PREPARE` time from `Permit`/`ctx.scopeKey` (`(:scope_key = '*' OR scope_key = :scope_key)`, ignoring any `scope_key` inside caller JSON params) against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
-- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (key domain), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
+- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (`key_cell`), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` Stage 4 walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
 - **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` operational `inspect` views (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
-- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical application sources (`lib/`, `cells/`, `resources/*.ts`, `views/`) and application schema rules, strictly excluding host environment blocks (`endpoints`, `vault`, `env`, `sim`). `world_sha256` applies solely to exported data snapshots.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Realm` deployment configuration (`realm.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
 
 ---
 
@@ -147,12 +147,12 @@
 | `blob_refs` | `(sha256, scope_key, ref_kind, ref_id)` |
 | `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
-| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
+| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
 | `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
-| `runtime_meta` | `(id = 1, world_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `world_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
+| `runtime_meta` | `(id = 1, realm_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `realm_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
-- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each DB pins one environment (`dev | sim | prod`); `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
+- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Realm` DB pins one environment (`dev | sim | prod`) matching `realm.json`; `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
 
 ### 2.2 Blobs: Bytes + Refs
 
@@ -181,9 +181,9 @@
 ### 2.4 Privacy
 
 **Three named guards, one owner (`assert_no_vault_leak` + `redact_secrets` + `synthesize_pii`):**
-- **`assert_no_vault_leak()`** — Resolved Host Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
-- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Host `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
-- **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `data trace --to-cell|--to-scenario`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
+- **`assert_no_vault_leak()`** — Resolved Engine Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
+- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Daemon `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
+- **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `init scaffold --from-corr`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
 
 ### 2.5 Dispatch & Execution Physics
 
@@ -192,7 +192,7 @@
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
 3. Spawn pure pre-bundled Bun subprocess (`BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
-4. Validate output schemas (Host zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
+4. Validate output schemas (Engine zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.
 
 **Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 2: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).
 
@@ -208,16 +208,16 @@
 - `migrate(vN → vN+1)` bumps `schema_ver`. Pure `upcastState` and `upcastSignal` upgrade stored `cells` and queued `Signal`s atomically during `apply`. Pending approval `Signal`s with stale `expected_epoch` or `view_fence` settle as `expired` (`E_CAS_DRIFT`).
 - **Forward-only recovery:** Rollback = re-apply prior `bundle_sha256` or `data restore <snap_id>`.
-- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_domain` matches target `Cell`) or the unique matching `s.ref(<key_domain>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
+- **OCC Fence (`expected_epoch` + `view_fence`):** `view_fence` carries `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }`. Admission Gate checks `expected_epoch` when present (`E_STALE_FENCE`), checks `params.scope_key` containment (`E_SCOPE_DENIED`), verifies all `View` `@fence-cols` are present in `window.fields` (`E_FIELD_MASKED`), resolves `target_key` from `partition_key` (when `key_cell` matches target `Cell`) or the unique matching `s.ref(<key_cell>)` field in the message payload (failing closed if unresolved), and verifies window containment (`(priority(after_key), after_key) < (priority(target_key), target_key) <= (priority(cut_key), cut_key)` using the `View`'s `-- @priority` order when present, failing closed with `E_HIDDEN_TARGET` if absent or outside bounds). Pre-Turn Gate re-evaluates `View` using `params` (bounded to `window.after_key`/`window.cut_key` when `window` is set), verifying `expected_result_sha256` against $\pi_{\text{sync}}$ and `expected_epoch` (`E_STALE_FENCE`). Never mutates stale facts.
 - `apply` checks `base_bundle_sha` CAS (`v1` = CAS only; `v2` adds `edit_locks`).
 
-### 2.8 Host `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
+### 2.8 Engine `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)
 
-*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Host `Io` executes HTTP(S).)*
+*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Engine `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per environment by host `endpoints` config in `system.manifest`, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively on the host—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
-- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Host `Io` driver resolves `baseUrlRef` to host-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Host Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `realm.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Realm` (`realm.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
+- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to realm-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
 - **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook & Telemetry HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
@@ -225,7 +225,7 @@
 ### 2.9 Snapshots, Backup & Restore
 
 - **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic hot `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`). `data restore <snap_id>` restores atomically.
-- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `world.manifest.json` (`world_id`, `world_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `world_id` (`E_IDENTITY_MISMATCH`), `world_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
+- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`realm_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `realm_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
 
 ---
 
@@ -245,12 +245,12 @@
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `.capcli-root` (`world_id` + optional endpoint), `system.manifest`, `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, `data trace`, or `init --seed`.
+`init` writes `.capcli-root` (`realm_id` + optional endpoint), `system.manifest` (portable `System` constraints), `.capcli/private/realm.json` (`Realm` deployment bindings), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
 
 ```text
 workspace/
-├── .capcli-root                     # world_id UUID + optional endpoint URI / env profile mapping
-├── system.manifest                  # capcli_version pin, env pin, sim mode, endpoints { baseUrl, egressHosts }, Vault backend, scale caps
+├── .capcli-root                     # realm_id UUID + optional endpoint URI / env profile mapping
+├── system.manifest                  # Portable System spec: capcli_version pin, scale caps, blob MIME/size rules
 ├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
 ├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
@@ -267,12 +267,12 @@
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
-└── .capcli/                         # HOST-OWNED
-    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): capcli.db, surface_sync.db, keys/, snapshots/
+└── .capcli/                         # DAEMON-OWNED
+    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): realm.json, capcli.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
-**`--scope <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unscoped) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --scope <cell_id>` rejects cross-cell edits outside the slice.
+**`--slice <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unsliced) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --slice <cell_id>` rejects cross-cell edits outside the slice.
 
 ---
 
@@ -296,7 +296,7 @@
 - **Affordances & Remedies:** Present on both `exit 0` (`affordances[]`) and failures (`diagnostic.remedy` + `diagnostic.next_command` / `affordances[]`); never embeds bearer tokens or `permit_id` values in `--permit` arguments.
 - **KV-Cache-Stable Ordering:** Deterministic field order across `--json` envelopes (stable prefix; volatile timestamps/cursors at tail).
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
-- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools rendered natively by `@dyffr/cli` and `@dyffr/mcp`; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes). Host hooks on `TransportApp` wire `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`) and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
+- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools rendered natively by `@dyffr/cli` and `@dyffr/mcp`; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes). Adapter hooks on `TransportApp` wire `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`) and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
 - **Output Mode Routing (`--format` / `--json` / Principal & PTY Guard):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all verbs. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 3: E_BANNED_FLAG` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and the client's `surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP mirrors `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). Non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
 - **Self-Steering `stdout` & MCP `content` Parity:** Every non-JSON `stdout` and `@dyffr/mcp` `content[0].text` response stays self-sufficient inside the token cage: failures append `! err=<CODE> [path="<f:l:c>"] remedy="<fix + next_cmd>"` on `stdout` (including after `@dyffr` OCC divergence frames), and `exit 0` responses (except `=:<CAS>` no-change polls) append one `≤ 20`-token `> next: <contextual command/syntax>` footer.
 - **Sync Fence Mapping (`--if-state` / `_sync.if_state`):** Surface parses `--if-state <Scope>/<State>:<CAS>[~ViewSig]` (rejects bare delta tokens with `E_STALE_FENCE`), verifies cache in `surface_sync.db` (`CAS === cached.view_cas && cached.bundle_sha === active_bundle_sha`), decodes `f<Fields>` to `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)`, constructs Engine's native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and maps rejections to `E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, or `E_STALE_FENCE`.
@@ -327,7 +327,7 @@
 **Banned at parser:** `--force`, `--override-budget`, `--force-prod`, `--verbose` → exit 3 (`E_BANNED_FLAG`).
 
 **13 Universal Flags (Frozen):**
-`--json`, `--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. Per-verb flags (`--scope`, `--recovery`, `--openapi`, `--format`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.
+`--json`, `--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. Per-verb flags (`--slice`, `--recovery`, `--openapi`, `--format`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.
 
 ### 4.3 Token Cage (Composed)
 
@@ -342,26 +342,26 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `[--seed]` initializes `.capcli-root` (`world_id`), `system.manifest`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --scope <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario>`, and `init resource <id> --openapi <url\|file> --ops <list> [--sync] \| [--infer-from-probe <corr>]`. |
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, domain gates, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--scope <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
+| **`init`** | `[--seed]` initializes `.capcli-root` (`realm_id`), `system.manifest`, `.capcli/private/realm.json`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--slice <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>` (causal intent tree), `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and for `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
-| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--sync-contracts`, `--scope <cell>`, `--sim`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
+| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--infer-rights`, `--slice <cell>`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
 | **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
-| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `trace <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock` (emits TypeScript `cells/<id>/`, `scenarios/*.ts`, `cells/<id>/fixtures/*.ts`, or `resources/*.ts` `simMock` stubs), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(world_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
+| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(realm_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
 `SKILL.md` ships as a static ≤ 30-line bootstrap card (the 2 invariants + 10-line `@dyffr` wire legend `@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `!big` + verbatim token rule for `--since`/`--if-state`), because every `stdout` emits its own contextual `> next:` / `! err=` remedy:
-1. **Anchor & Blueprint:** Check `status` (`can_invoke_now`), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `data trace --to-mock`), scaffold world contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in scoped worktrees (`init worktree --scope <cell>`).
+1. **Anchor & Blueprint:** Check `status` (`can_invoke_now`), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
 2. **Verify & Guard:** Follow `stdout` `> next:` / `! err=` remedies (`verify --fast`, `verify`, `apply`, `--if-state <token>`). Halt cleanly on `exit 6` (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`).
 
 ---
@@ -371,7 +371,7 @@
 **Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**
 
 Stages:
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` host staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--scope` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--sync-contracts` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (`..`, leading `/`, null bytes rejected) from the RPC-streamed source archive in an isolated `0700` staging dir; runs `typescript` compiler API typecheck (with `lib.*.d.ts` embedded in `$bunfs` for single-binary portability) against candidate bundle contracts + static AST traversal (bans dynamic imports, bare imports outside `@capcli/sdk` and type-only `@capcli/contracts`, `as` type assertions except `as const`, dynamic `cell()` control flow, middleware/plugin hooks, `eval`/`new Function`, `async`/`Promise`/timers, `process.*`, `globalThis`, `Bun.*` I/O globals, `node:*`, `fetch`, `WebSocket`, sleep, clock/RNG, sockets, FS, cross-cell imports escaping `cells/<id>/` except `lib/`), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
 2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js` (automatically piping `schemaVer < manifest.schema_ver` fixtures through `upcastState`/`upcastSignal`).
 3. **Resources & OpenAPI:** Validate `resources/*.ts` (AST purity, pinned `spec_sha256` & `≤ 20`-op schemas, SSRF host rules, and optional mock stubs—in-memory only; secrets never persisted).
 4. **View SQL Proof (Zero-Dep SQL Lexer + `{ readonly: true }` `.prepare()`):** Resolves `prefetch[]` against workspace `views/*.sql`; strips comments/literals to whitelist single-statement `SELECT`/`WITH` only, denies `ATTACH`, `PRAGMA`, writes, DDL, `load_extension`, `writefile`, `readfile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL; walks projection expressions and aliases to forbid deriving any column from `@secret` fields (`E_VERIFY_VIEW`) and propagate `@volatile` from `state_epoch`/`last_ts`; enforces `(:scope_key = '*' OR scope_key = :scope_key)` + `LIMIT :limit` + keyset pagination + `-- @key` unique cursor column matching `ORDER BY` (plus optional `-- @cell`, `-- @priority` leading `ORDER BY` with composite `:cursor_priority, :cursor`, `-- @optional`, and `-- @fence-cols`) + complete ordered view column schemas in `registry.json`; compiles & proves A/B tenant isolation via `{ readonly: true }` `bun:sqlite` `.prepare()`.
@@ -385,7 +385,7 @@
 
 ### 5.2 OpenAPI JSON Sync (`init resource`)
 
-- **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--sync]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
+- **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--fetch]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
 - **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only and pins schemas + `spec_sha256` inside `resources/<id>.ts`.
 - **SSRF-validates source URL and `servers[].url`**, generates `resources/<id>.ts` (config + locked schemas + inline sim mock stubs) + `.capcli/public/sdk/contracts.d.ts` `Io` types (consumes zero `lib/` LOC budget).
 
@@ -437,10 +437,10 @@
 ### Day-1 (`v1` Cohesive Core)
 - Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
 - Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `ctx.awaitIo()` / `ctx.awaitSend()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` (`views.<k>.fence()`) CAS + inbound `require_right` gating.
-- Unified `Permit` (`human | agent | system`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
+- Unified `Permit` (`human | agent | service`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
 - Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
 - Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
-- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--slice` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `init scaffold --from-corr`).
 
 ### Deferred to `v2`
 
@@ -461,21 +461,21 @@
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
 | `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
-| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per environment in host `system.manifest` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
+| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `realm.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
-| `world_id` | Immutable UUID generated in `runtime_meta` and `.capcli-root` on `init`; `import` rejects mismatched `world_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
+| `Realm` | Deployed capability and storage instance (`realm_id` UUID in `runtime_meta` + `.capcli-root`, `.capcli/private/realm.json`, `capcli.db`, `permits`, `root.key`); `import` rejects mismatched `realm_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.audit_meta_json`. |
 | `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
-| `principal` | `Permit` identity class: `human \| agent \| system`. |
+| `principal` | `Permit` identity class: `human \| agent \| service`. |
 | `read_epoch` | Monotonic `runtime_meta.write_seq` captured when a `View` executes; `stale_snapshot` warns if `< current write_seq`. |
 | `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
-| `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/`. |
+| `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/` (or exported with `snapshot.manifest.json` and `snapshot_sha256`, *v2*). |
+| `System` | Portable application specification (`system.manifest`, `lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) compiled into a `Bundle`. |
 | `taint` | Trust provenance on `Permit` (`clean \| untrusted`). `untrusted` blocks `require_clean` targets until sanitized by a `clean` principal. |
 | `turn_budget` | Shared credit pool on `root_id` (`1 unit = 1 Cell turn or 1 Io request`). |
 | `upcastSignal` | Optional pure function exported by a `Cell` to upgrade queued `Signal` payloads across `schema_ver` migrations during `apply`. |
 | `upcastState` | Optional pure function exported by a `Cell` to upgrade persisted `cells.json_state` rows across `schema_ver` migrations during `apply`. |
-| `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in host memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
-| `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }` (lowered by Surface from `--if-state` / `_sync.if_state`) enforcing `key_domain` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
-| `Working Slice` | Dev-tooling slice (`--scope <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |
+| `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in Engine memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
+| `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256, window?: { key_cell?, after_key?, cut_key?, fields? } }` (lowered by Surface from `--if-state` / `_sync.if_state`) enforcing `key_cell` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
+| `Working Slice` | Dev-tooling slice (`--slice <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -26,8 +26,8 @@
 ├── views/
 │   └── buyer_risk_profile.sql        # Scoped read-only projection (keyset + LIMIT + :scope_key)
 ├── scenarios/
 │   └── escrow_e2e.ts                 # Deterministic E2E scenario (clock advance, fault & webhook injection)
-└── .capcli/                          # Host-owned (created by `capcli init`)
-    ├── private/                      # 0700 capcli:capcli (capcli.db, surface_sync.db, keys/, snapshots/)
+└── .capcli/                          # Daemon-owned (created by `capcli init`)
+    ├── private/                      # 0700 capcli:capcli (realm.json, capcli.db, keys/, snapshots/)
     └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/contracts.d.ts, capcli.sock)
 ```
 
@@ -35,28 +35,10 @@
 
 ### `system.manifest`
 
 ```json
 {
   "capcli_version": "1.0.0",
-  "env": "sim",
-  "sim": {
-    "mode": "mock"
-  },
-  "endpoints": {
-    "stripe_api": {
-      "baseUrl": "https://api.stripe.com/v1",
-      "egressHosts": ["api.stripe.com"]
-    },
-    "slack_api": {
-      "baseUrl": "https://slack.com/api",
-      "egressHosts": ["slack.com"]
-    }
-  },
-  "vault": {
-    "backend": "host_store"
-  },
   "limits": {
-    "max_workers": 8,
     "timeout_ms": 10000,
     "lease_ttl_ms": 30000,
     "max_attempts": 3,
@@ -74,6 +56,31 @@
   }
 }
 ```
+
+### `.capcli/private/realm.json`
+
+```json
+{
+  "env": "sim",
+  "sim": {
+    "mode": "mock"
+  },
+  "endpoints": {
+    "stripe_api": {
+      "baseUrl": "https://api.stripe.com/v1",
+      "egressHosts": ["api.stripe.com"]
+    },
+    "slack_api": {
+      "baseUrl": "https://slack.com/api",
+      "egressHosts": ["slack.com"]
+    }
+  },
+  "vault": {
+    "backend": "host_store"
+  },
+  "max_workers": 8
+}
+```
 
 ### `tsconfig.json` (Generated by `capcli init`)
 
@@ -234,11 +241,11 @@
 
 ```bash
 # 1. Initialize lazy workspace, SQLite DB, keys, root Permit, SKILL.md, tsconfig.json
 capcli init --env sim
-# -> writes system.manifest (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
+# -> writes .capcli-root, system.manifest, .capcli/private/realm.json (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
 
 # 1b. Import OpenAPI lock & bootstrap stripe resource config before authoring dependent Cells
-capcli init resource stripe --openapi https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json --ops create_intent,capture,refund --sync
+capcli init resource stripe --openapi https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json --ops create_intent,capture,refund --fetch
 
 # 2. Out-of-band Vault secret provisioning (never touches journal)
 printf 'sk_live_xxx' | capcli permit secret set vault://stripe_sk
@@ -254,9 +261,9 @@
   --rights "send:escrow_order.*,send:buyer_profile.*,io:stripe.create_intent,view:overview,view:subsequences,view:buyer_risk_profile" \
   --json
 
-# 3b. Grant & bind narrow untrusted system Permit to Stripe webhook ingress dynamically in capcli.db
+# 3b. Grant & bind narrow untrusted service Permit to Stripe webhook ingress dynamically in capcli.db
 capcli permit grant \
-  --principal system \
+  --principal service \
   --taint untrusted \
   --scope-key '*' \
   --webhook stripe \
@@ -295,8 +302,8 @@
 
 # 7. Inspect recurring corr_id patterns and crystallize into Cell / Scenario
 capcli query subsequences
-capcli data trace corr_probe_1 --to-cell
-capcli data trace corr_probe_1 --to-scenario
+capcli init scaffold --from-corr corr_probe_1 --to-cell
+capcli init scaffold --from-corr corr_probe_1 --to-scenario
 ```
 
 ### Step C — Verify & Governed Cutover (`verify`, `apply`, `inspect`)
```



```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -40,7 +40,7 @@
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
    - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
    - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
-   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`realm_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -74,7 +74,7 @@
 - **Authoring Formats & Shared Code:**
   - Single-file: `cells/<id>.ts` exporting `{ manifest, handle, fixtures }` via `cell(...).build()` (or direct exports).
   - Flat directory: `cells/<id>/` (`index.ts` calling `cell(...).build()`, split pure files in `src/`, and `fixtures/`). Nested sub-cells and separate hand-maintained `cell.manifest` JSON files forbidden.
   - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
 - **One Storage Model (`JSON` + Expression Indexes):**
-  - Stateful `CellInstance`s (`partitioned(partition_by, opts?)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `dedup_keys` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
+  - Stateful `Cell` partitions (`partitioned(partition_by, opts?)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `dedup_keys` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
   - Multi-row invariants lift `partition_key` to the invariant boundary (e.g., `ledger_id`) inside one JSON document.
   - Fast relational lookups declare inline `.index()` tags on `s.*` fields or typed field-path tuples inside `.state(schema, (st) => st.index([...]))` (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
   - `@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, semantic fence projection (`π_sync` vs `π_render`), and code-derived ontology generation uniformly.
@@ -140,7 +140,7 @@
 - **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Realm` deployment configuration (`realm.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
 
 ---
 
@@ -150,7 +150,7 @@
 | `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
 | `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
 | `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
-| `runtime_meta` | `(id = 1, realm_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `realm_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
+| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `instance_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
-- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Realm` DB pins one environment (`dev | sim | prod`) matching `realm.json`; `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
+- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Instance` DB pins one environment (`dev | sim | prod`) matching `instance.json`; `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
 
 ### 2.2 Blobs: Bytes + Refs
 
@@ -216,8 +216,8 @@
 
 *(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Engine `Io` executes HTTP(S).)*
 
-- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `realm.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Realm` (`realm.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
-- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to realm-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
+- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `instance.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Instance` (`instance.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
+- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to instance-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
 - **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook & Telemetry HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
@@ -225,7 +225,7 @@
 ### 2.9 Snapshots, Backup & Restore
 
 - **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic hot `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`). `data restore <snap_id>` restores atomically.
-- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`realm_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `realm_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
+- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`instance_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `instance_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
 
 ---
 
@@ -245,12 +245,12 @@
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `.capcli-root` (`realm_id` + optional endpoint), `system.manifest` (portable `System` constraints), `.capcli/private/realm.json` (`Realm` deployment bindings), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
+`init` writes `.capcli-root` (`instance_id` + optional endpoint), `system.manifest` (portable `System` constraints), `.capcli/private/instance.json` (`Instance` deployment bindings), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
 
 ```text
 workspace/
-├── .capcli-root                     # realm_id UUID + optional endpoint URI / env profile mapping
+├── .capcli-root                     # instance_id UUID + optional endpoint URI / env profile mapping
 ├── system.manifest                  # Portable System spec: capcli_version pin, scale caps, blob MIME/size rules
 ├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
@@ -268,7 +268,7 @@
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
 └── .capcli/                         # DAEMON-OWNED
-    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): realm.json, capcli.db, keys/, snapshots/
+    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, keys/, snapshots/
     └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
@@ -342,7 +342,7 @@
 
 | Verb | Behavior |
 |---|---|
-| **`init`** | `[--seed]` initializes `.capcli-root` (`realm_id`), `system.manifest`, `.capcli/private/realm.json`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
+| **`init`** | `[--seed]` initializes `.capcli-root` (`instance_id`), `system.manifest`, `.capcli/private/instance.json`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
 | **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--slice <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
 | **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>` (causal intent tree), `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
 | **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
@@ -351,7 +351,7 @@
 | **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
 | **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(realm_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(instance_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
@@ -461,9 +461,9 @@
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
 | `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
-| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `realm.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
+| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `instance.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
 | `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
-| `Realm` | Deployed capability and storage instance (`realm_id` UUID in `runtime_meta` + `.capcli-root`, `.capcli/private/realm.json`, `capcli.db`, `permits`, `root.key`); `import` rejects mismatched `realm_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
+| `Instance` | Deployed capability and storage instance (`instance_id` UUID in `runtime_meta` + `.capcli-root`, `.capcli/private/instance.json`, `capcli.db`, `permits`, `root.key`); `import` rejects mismatched `instance_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 3). |
 | `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.audit_meta_json`. |
 | `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
 | `principal` | `Permit` identity class: `human \| agent \| service`. |
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -27,7 +27,7 @@
 ├── scenarios/
 │   └── escrow_e2e.ts                 # Deterministic E2E scenario (clock advance, fault & webhook injection)
 └── .capcli/                          # Daemon-owned (created by `capcli init`)
-    ├── private/                      # 0700 capcli:capcli (realm.json, capcli.db, keys/, snapshots/)
+    ├── private/                      # 0700 capcli:capcli (instance.json, capcli.db, keys/, snapshots/)
     └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/contracts.d.ts, capcli.sock)
 ```
 
@@ -57,7 +57,7 @@
 }
 ```
 
-### `.capcli/private/realm.json`
+### `.capcli/private/instance.json`
 
 ```json
 {
@@ -241,7 +241,7 @@
 
 ```bash
 # 1. Initialize lazy workspace, SQLite DB, keys, root Permit, SKILL.md, tsconfig.json
-capcli init --env sim
-# -> writes .capcli-root, system.manifest, .capcli/private/realm.json (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
+capcli init --env sim
+# -> writes .capcli-root, system.manifest, .capcli/private/instance.json (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
 
 # 1b. Import OpenAPI lock & bootstrap stripe resource config before authoring dependent Cells
```

