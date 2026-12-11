**`x = 3` parts total:**
- **Part 1/3:** `docs/capcli.architecture.md` `§0–§2.4` — DB-resident bundles/config, `CAPCLI_STATE_DIR`, declarative env/secret injection, native `WalMirror` + `If-Match` fencing.
- **Part 2/3:** `docs/capcli.architecture.md` `§2.5–§7` — Idempotent `Io` + mirror flush fence, `data restore`, `topology_mode: sharded`, zero-ceremony `up` boot/`apply`.
- **Part 3/3:** `docs/capcli.demo.md` `§1, §2, §9` — `.capcli-root` mirror URI, `instance.json`, container/env zero-ceremony walkthrough.

---

### Part 1/3 — `docs/capcli.architecture.md` (`§0–§2.4`)

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -38,7 +38,7 @@ Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, affordances, control-plan
     ↓ calls
 Governance (verify Stages 1-6, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
-Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
+Engine     (cells, signals, io_outbox, blobs, bundles, permits, views, journal, WalMirror, subprocess runner, capcli.db)
 ```
 
 No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
@@ -51,10 +51,11 @@ Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subproces
    - Host OS confinement (FS, network, cgroups) is strictly delegated to the outer OS/container boundary (`status` reports `isolation: host-confined | cooperative`).
 2. **Coding Agent Workspace Boundary:**
    - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
-   - `.capcli/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
-   - `.capcli/public/` (`bundles/`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
-   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id` + `unix://.../.capcli/public/capcli.sock`), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` enforcing local UID pinning on `unix://`). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
+   - `CAPCLI_STATE_DIR` overrides the `.capcli/` root (defaulting to `./.capcli`; recommended on local container NVMe/tmpfs outside Git bind mounts so SQLite `-wal`/`-shm` avoid VirtioFS/NFS locking bugs and UID collisions).
+   - `<state>/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
+   - `<state>/public/` (`bundles/` local cache hydrated from `capcli.db`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
+   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or mTLS/bearer `https://`), resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` pinning shared-host `unix://` connections; single-tenant containers authenticate via bearer/mTLS without multi-UID host friction). `VaultRef`s (`vault://*`) and optional `CAPCLI_MASTER_KEY` resolve declaratively from env/mounted secret files (`CAPCLI_VAULT_*` / `/run/secrets/*`) or host secret store. `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.
 
 **Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.
 
@@ -129,7 +130,7 @@ permits(id, root_id, token_hash, principal, taint, scope_key,
 - **`principal: human | agent | service`:**
   - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
   - `service`: internal automation and webhook grants (`taint: clean` or `untrusted`, bound via `webhook_resource`).
-- **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256). `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
+- **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256) inside `capcli.db`—so existing `CAPCLI_PERMIT` tokens continue working automatically after restore on any machine without re-provisioning. `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`, or `affordances[]`.
 - **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `send:<cell>[.<msg>]`, `send:topic.<name>`, `view:<id>`, `io:<resource_id>[.<op>]`, `approve:<gate>` (suffix `.*` wildcard supported; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 2: E_CONTRACT_VIOLATION`). Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
 - **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 2: E_TAINT_REJECTED`); `untrusted` `Mutate` marks `cells.taint = 'untrusted'`, forcing `ctx.taint = 'untrusted'` on subsequent turns until a `clean` `Permit` executes a `require_clean: true` message that commits `Mutate` (resetting `cells.taint = 'clean'`).
 - **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. When `Permit.scope_key !== '*'`, CLI auto-defaults `--scope-key` to `Permit.scope_key`; explicit `--scope-key` may only narrow `Permit.scope_key` (`exit 2: E_SCOPE_DENIED` otherwise).
@@ -144,7 +145,7 @@ permits(id, root_id, token_hash, principal, taint, scope_key,
 - **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` operational `inspect` views (`overview`, `subsequences`, `dlq`, `traces`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
 - **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is the JCS SHA-256 over semantic columns ($\pi_{\text{sync}}$, stripping `@volatile` and `@noise`) + `pagination`, and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
-- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `.capcli/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
+- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `<state>/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `apply` persists the verified `Bundle` inside `capcli.db` (`bundles` table) atomically with `active_bundle_sha`, treating `<state>/public/bundles/<sha>/` as an ephemeral cache auto-hydrated on `up`. `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`). `snapshot_sha256` applies solely to exported `Snapshot`s.
 
 ---
 
@@ -152,7 +153,7 @@ permits(id, root_id, token_hash, principal, taint, scope_key,
 
 ### 2.1 One File: `capcli.db`
 
-All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, periodic `PASSIVE`/`TRUNCATE` checkpoints, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections).
+All ACID runtime state lives in **one SQLite file** at `<state>/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=NORMAL`, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections). When `mirror` is `none`, `Engine` runs periodic `PASSIVE`/`TRUNCATE` checkpoints; when `mirror` is active (`s3://...`), `Engine` sets `PRAGMA wal_autocheckpoint = 0` and owns WAL checkpoints directly (`WalMirror`).
 
 | Table | Purpose & Closed Statuses |
 |---|---|
@@ -161,15 +162,17 @@ All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.d
 | `io_outbox` | `(id, signal_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status [pending\|in_flight\|done\|ambiguous\|failed])` |
 | `blobs` | `(sha256, bytes, mime, created_at)` — strictly in SQLite (`max_upload_bytes: 10 MB`, `allowed_mime`). Zero filesystem blob files. |
 | `blob_refs` | `(sha256, scope_key, ref_kind, ref_id)` |
+| `bundles` | `(bundle_sha256 PRIMARY KEY, registry_json, contracts_dts, artifacts_zst, created_at)` — Immutable verified `Bundle` bytes committed on `apply` for self-contained cold hydration. |
 | `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
 | `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
 | `pending_applies` | `(id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Owned strictly by Governance; writes do not increment `runtime_meta.write_seq`. |
-| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, active_bundle_sha TEXT)` — Immutable UUID `instance_id` + single-row monotonic counter incremented inside every Engine `BEGIN IMMEDIATE` write txn across `cells`, `signals`, `io_outbox`, and `permits`. |
+| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, active_bundle_sha TEXT, instance_config_json TEXT, mirror_epoch INTEGER, mirror_gen INTEGER)` — Immutable UUID `instance_id`, non-secret `Instance` config, active bundle/mirror pointers, and monotonic `write_seq` incremented on every Engine write txn. |
 | `edit_locks` | *(v2 only; v1 = bundle CAS)* |
 
+- **Native Agnostic `WalMirror` (`none | s3://...` over HTTPS `fetch` + SigV4):** Requires zero sidecar binaries or scripts. The bucket stores one CAS pointer `head.json` (`{ epoch, holder_id, gen, wal_bytes, base_key, heartbeat_ts }`, updated strictly via S3 conditional `PUT If-Match: <etag>`), generation snapshots `base_<gen>.db.zst`, and sequential `-wal` byte segments `wal_<gen>/<seq>.chunk`. `Engine` ships appended WAL chunks (default async ~100ms batch; `mirror_sync: true` blocks every commit on `head.json` `PUT` for zero-RPO), and cuts `base_<gen+1>.db.zst` cleanly via `PRAGMA wal_checkpoint(TRUNCATE)` when `wal_bytes` hits threshold. Any displaced node receiving HTTP `412 Precondition Failed` on `head.json` halts dispatch immediately—preventing split-brain across machines/containers without manual stop ceremonies.
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 2`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
-- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Instance` DB pins one environment (`dev | sim | prod`) matching `instance.json`; `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `.capcli/private/archive/` (`inspect`/`query` surface archive boundaries and scan archives transparently under `--include-archive`).
+- **Substrate, Environment Pin & Sweep:** `PRAGMA user_version` + boot/verify `PRAGMA` drift check (`exit 3: E_SCHEMA_DRIFT`). Each `Instance` DB pins one environment (`dev | sim | prod`) in `runtime_meta.instance_config_json` (hydrated from `instance.json`/env on init/override); `--env` mismatches fail `exit 3: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 2: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `<state>/private/archive/` (or `mirror` archive prefix before deleting local rows when `mirror` is active; `journal_archive_mode: disabled` skips deletion and sizes `capcli.db` to RTO).
 
 ### 2.2 Blobs: Bytes + Refs
 
@@ -182,7 +185,7 @@ All ACID runtime state lives in **one SQLite file** at `.capcli/private/capcli.d
 
 ### 2.3 One Lifecycle Owner
 
-One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its local `surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
+One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (skips instances with queued `signals` or `pending` `io_outbox`), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` invalidates its local `surface_sync.db` cache independently via `read_epoch` / `active_bundle_sha` change detection.)
 
 ### 2.4 Privacy
 
 **Three named guards, one owner (`assert_no_vault_leak` + `redact_secrets` + `synthesize_pii`):**
 - **`assert_no_vault_leak()`** — Resolved Engine Vault literals + SHA-256 hashes of Vault literals only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
-- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Daemon `dyffr_hmac.key` in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which never enter `capcli.db`.
+- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Daemon `dyffr_hmac.key` (derived deterministically from `CAPCLI_MASTER_KEY` when set, else host-generated) in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which resolve from host store or declarative env/secret mounts and never enter `capcli.db`.
 - **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `init scaffold --from-corr`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.
```

Say `next` for **Part 2/3**.



### Part 2/3 — `docs/capcli.architecture.md` (`§2.5–§8`)

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -194,7 +194,7 @@ One module owns: tombstone GC (`tombstone_grace_ms`: 24h), ephemeral TTL GC (ski
 
 ### 2.5 Dispatch & Execution Physics
 
-**Admission vs Pre-Turn Gate:** Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, active-signal + `dedup_keys` idempotency (returning no-op `exit 0, state_modified: false` on hit without double-debiting), `precondition.expected_epoch` (fail-fast `E_STALE_FENCE`), `precondition.view_fence` window/visibility, `corr_id` `turn_budget_ceiling`, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit` / `root_id`, `turn_budget_ceiling`, and `precondition` atomically at Pre-Turn Gate before executing the turn.
+**Admission vs Pre-Turn Gate:** Both gates execute exclusively on the active writer (`up`), never on read replicas. Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, active-signal + `dedup_keys` idempotency (returning no-op `exit 0, state_modified: false` on hit without double-debiting), `precondition.expected_epoch` (fail-fast `E_STALE_FENCE`), `precondition.view_fence` window/visibility, `corr_id` `turn_budget_ceiling`, queue depth, and disk margin before inserting into `signals` (`exit 2` + `denied` journal row on failure). Dispatcher re-verifies `Permit` / `root_id`, `turn_budget_ceiling`, and `precondition` atomically at Pre-Turn Gate before executing the turn; `permit revoke` flushes `WalMirror` (`head.json` `If-Match`) before acknowledging when `mirror` is active.
 
 1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_CONTRACT_VIOLATION` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
 2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
@@ -234,13 +234,13 @@ Every `Cell` turn returns an ordered array drawn strictly from 5 closed variants
 
 - **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `instance.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Instance` (`instance.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
 - **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to instance-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. Hardened fetch (redirect: manual; block raw IPs/RFC1918/link-local) + budget debit → 5. Reconcile headers & assert_no_vault_leak`.
-- **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
+- **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `io_outbox.idempotency_key` derives deterministically via `HMAC(permit_id, signal_id, op_seq)` (matching `ctx.uuid()`), preventing duplicate upstream calls if a replicated `Signal` replays across an async RPO boundary. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` (and flush `WalMirror` `head.json` `If-Match` when `mirror` is active) *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
 - **Webhook & Telemetry HTTP Edge (`up`):** Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); returns standard HTTP responses (`202` accepted, `401` invalid signature/timestamp replay, `413` over `max_webhook_payload_bytes`, `429` queue full)—never CLI JSON envelopes. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
 - **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).
 
 ### 2.9 Snapshots, Backup & Restore
 
-- **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic hot `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`). `data restore <snap_id>` restores atomically.
+- **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic non-destructive `VACUUM INTO <state>/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`, never truncating live WAL). `data restore <snap_id>` requires `up` stopped (`down`), replaces `capcli.db` atomically, and—when `mirror` is active—uploads the restored base snapshot while bumping `mirror_epoch` + `mirror_gen` in `head.json` (`If-Match`).
 - **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`instance_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `instance_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 3`).
 
 ---
@@ -259,11 +259,11 @@ capcli/
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `.capcli-root` (`instance_id` + optional endpoint), `system.manifest` (portable `System` constraints), `.capcli/private/instance.json` (`Instance` deployment bindings), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `.capcli/public/sdk/`), `SKILL.md`, and `.capcli/` only; domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
+`init` writes `.capcli-root` (`instance_id`, optional `mirror` URI, and optional endpoint), `system.manifest` (portable `System` constraints), `<state>/private/instance.json` (synced into `runtime_meta.instance_config_json`), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `<state>/public/sdk/`), `SKILL.md`, and `<state>/` (`CAPCLI_STATE_DIR`, `.gitignore`d); domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
 
 ```text
 workspace/
-├── .capcli-root                     # instance_id UUID + optional endpoint URI / env profile mapping
+├── .capcli-root                     # instance_id UUID + optional mirror URI (none|s3://...) + endpoint URI / env profile mapping
 ├── system.manifest                  # Portable System spec: capcli_version pin, scale caps, blob MIME/size rules
 ├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
 ├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
@@ -282,9 +282,9 @@ workspace/
 │   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
 ├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
-└── .capcli/                         # DAEMON-OWNED
+└── .capcli/                         # DAEMON-OWNED (relocatable via CAPCLI_STATE_DIR)
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, keys/, snapshots/
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (+ .js), sdk/ (+ contracts.d.ts), capcli.sock
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
 **`--slice <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unsliced) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --slice <cell_id>` rejects cross-cell edits outside the slice.
@@ -355,7 +355,7 @@ Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16
 | **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
 | **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`.capcli/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Stateless `(instance_id, scope_key)` L7 routing proxies distribute tenants across independent `capcli.db` nodes while keeping single-DB ACID per `scope_key`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `unix://` (`<state>/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener. When `mirror` (`s3://...` in `.capcli-root` / `CAPCLI_MIRROR`) is configured, `up` requires zero manual restore or stop ceremonies: it atomically claims `head.json` via `If-Match` (fencing superseded nodes with `412`), pulls missing `base_<gen>.db.zst` + `wal_<gen>/*` chunks into `<state>/private/capcli.db`, hydrates `<state>/public/bundles/` + `sdk/` caches, runs crash recovery, and starts serving. `down` drains cleanly on `SIGTERM` (flushing final WAL chunks when mirrored); `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Under `topology_mode: sharded`, stateless `(instance_id, scope_key)` L7 routing proxies distribute tenants across independent `1 Instance = 1 capcli.db = 1 mirror prefix` shards (disabling cross-scope `Send` with `E_SCOPE_DENIED`) while using `read_epoch` (`write_seq`) for read-your-writes replica routing. |
 
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
 
@@ -392,7 +392,7 @@ Artifacts requiring confirmation stage at most **1 row in `pending_applies` per
 | `loosening` *(authority/egress = confirm in all envs)* | auto | confirm | confirm |
 | `golden_edit` *(incl. golden retire)* | auto | confirm | confirm |
 
-Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count). `apply <bundle> --stage` executes Stage 5 upcasters dry-run against a live `VACUUM INTO` snapshot of the target DB for remote CI staging. Every cutover takes an automatic `VACUUM INTO .capcli/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, enables an atomic ingress admission fence while draining leased turns, executes `upcastState`/`upcastSignal` in batched cold `BUN_BE_BUN=1` subprocesses and reconciles new `idx_cell_*` indexes non-blockingly (`PRAGMA busy_timeout`) outside the final swap lock, commits upgraded rows (verifying `state_epoch` CAS) and `runtime_meta.active_bundle_sha` atomically inside `< 50 ms` `BEGIN IMMEDIATE`, verifies `VaultRef` presence, promotes `contracts.d.ts` and syncs `SKILL.md`, and lifts the fence (never silently un-quarantines `quarantined` `Cell`s—`data repair <cell>` owns explicit quarantine recovery). `apply --reject <pending_id>` marks the staged bundle `rejected`.
+Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count). `apply <bundle> --stage` executes Stage 5 upcasters dry-run against a live `VACUUM INTO` snapshot of the target DB for remote CI staging. Every cutover takes an automatic `VACUUM INTO <state>/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, enables an atomic ingress admission fence while draining leased turns, executes `upcastState`/`upcastSignal` in batched cold `BUN_BE_BUN=1` subprocesses and reconciles new `idx_cell_*` indexes non-blockingly (`PRAGMA busy_timeout`) outside the final swap lock, commits upgraded rows (verifying `state_epoch` CAS), the verified `Bundle` row in `bundles`, and `runtime_meta.active_bundle_sha` atomically inside `< 50 ms` `BEGIN IMMEDIATE`, hydrates `<state>/public/bundles/<sha>/`, verifies `VaultRef` presence, promotes `contracts.d.ts` and syncs `SKILL.md`, and lifts the fence (never silently un-quarantines `quarantined` `Cell`s—`data repair <cell>` owns explicit quarantine recovery). `apply --reject <pending_id>` marks the staged bundle `rejected`.
 
 **Replay:** Under **current policy**, not historical. Result-hash comparison. Live `prod` `Io` ops require `--confirm` under a `human` `Permit`.
 
@@ -429,7 +429,7 @@ Artifacts requiring confirmation stage at most **1 row in `pending_applies` per
 ## 7. Delivery Boundary
 
 ### Day-1 (`v1` Cohesive Core)
-- Single-writer `bun:sqlite` Engine (`.capcli/private/capcli.db` `0700`, WAL + checkpoint guard, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
+- Single-writer `bun:sqlite` Engine (`<state>/private/capcli.db` `0700` via `CAPCLI_STATE_DIR`, WAL + checkpoint guard, native `WalMirror` `none | s3://...` with `If-Match` fencing + generation WAL, DB-backed `bundles`, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
 - TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, outer host confinement, AST purity + double-run determinism, `HMAC` `ctx.uuid`).
 - Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `ctx.awaitIo()` / `ctx.awaitSend()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` (`views.<k>.fence()`) CAS + inbound `require_right` gating.
 - Unified `Permit` (`human | agent | service`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
@@ -449,7 +449,7 @@ Artifacts requiring confirmation stage at most **1 row in `pending_applies` per
 | Term | Definition |
 |---|---|
 | `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
-| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`) in `.capcli/public/bundles/<bundle_sha256>/`. |
+| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`), persisted in `capcli.db` (`bundles` table) on `apply` and cached in `<state>/public/bundles/<bundle_sha256>/`. |
 | `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
 | `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
 | `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `instance.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
```

Say `next` for **Part 3/3** (`docs/capcli.demo.md`).



### Part 3/3 — `docs/capcli.demo.md` (`§1, §2, §9`)

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -22,9 +22,9 @@ escrow-system/
 ├── views/
 │   └── buyer_risk_profile.sql        # Scoped read-only projection (keyset + LIMIT + :scope_key)
 ├── scenarios/
 │   └── escrow_e2e.ts                 # Deterministic E2E scenario (clock advance, fault & webhook injection)
-└── .capcli/                          # Daemon-owned (created by `capcli init`)
+└── .capcli/                          # Daemon-owned, .gitignore'd (relocatable via CAPCLI_STATE_DIR)
     ├── private/                      # 0700 capcli:capcli (instance.json, capcli.db, keys/, snapshots/)
-    └── public/                       # 0755 capcli:capcli (bundles/<sha>/, sdk/contracts.d.ts, capcli.sock)
+    └── public/                       # 0755 capcli:capcli (bundles/<sha>/ hydrated cache, sdk/contracts.d.ts, capcli.sock)
 ```
 
 ---
 
 ## 2. Root Config Files
 
+### `.capcli-root`
+
+```json
+{
+  "instance_id": "2c8d1b5a-4f9e-4c11-9c71-8e4b0a9d3120",
+  "mirror": "s3://escrow-bucket/sim"
+}
+```
+
 ### `system.manifest`
 
 ```json
@@ -51,6 +60,9 @@ escrow-system/
 ```json
 {
   "env": "sim",
+  "mirror_sync": false,
+  "topology_mode": "standalone",
+  "journal_archive_mode": "disabled",
   "sim": {
     "mode": "mock"
   },
@@ -64,7 +76,7 @@ escrow-system/
     }
   },
   "vault": {
-    "backend": "host_store"
+    "backend": "env_or_host_store"
   },
   "max_workers": 8
 }
@@ -577,15 +589,14 @@ declare module '@capcli/contracts' {
 
 ```bash
 # 1. Initialize lazy workspace, SQLite DB, keys, root Permit, SKILL.md, tsconfig.json
-capcli init --env sim
+capcli init --env sim --mirror s3://escrow-bucket/sim
 # -> writes .capcli-root, system.manifest, .capcli/private/instance.json (env=sim), tsconfig.json, SKILL.md, .capcli/{private,public}
 
 # 1b. Import OpenAPI lock & bootstrap stripe resource config before authoring dependent Cells
 capcli init resource stripe --openapi https://raw.githubusercontent.com/stripe/openapi/master/openapi/spec3.json --ops create_intent,capture,refund --fetch
 
-# 2. Out-of-band Vault secret provisioning (never touches journal)
-printf 'sk_live_xxx' | capcli permit secret set vault://stripe_sk
-printf 'whsec_xxx'   | capcli permit secret set vault://stripe_whsec
-printf 'xoxb_xxx'    | capcli permit secret set vault://slack_bot_token
+# 2. Declarative Vault secret provisioning via env/mounted secrets (or `capcli permit secret set`; never touches journal)
+export CAPCLI_VAULT_STRIPE_SK="sk_live_xxx"
+export CAPCLI_VAULT_STRIPE_WHSEC="whsec_xxx"
+export CAPCLI_VAULT_SLACK_BOT_TOKEN="xoxb_xxx"
 
 # 3. Grant attenuated entry Permit to autonomous agent scoped strictly to tenant_acme
 #    Grants edge entry rights only; downstream Cell effects use verified manifest.required_rights
@@ -625,6 +636,12 @@ capcli permit grant \
 # 4. Start dispatcher, Io driver, webhook server, and RPC listeners (local unix domain socket + optional https)
 capcli up --env sim --webhook-addr 127.0.0.1:8080 --rpc-addr 127.0.0.1:8443
 
+# 4b. Zero-ceremony container / new-machine move (no manual restore or stop-old-machine ritual):
+#     git clone <repo> && export CAPCLI_STATE_DIR=/var/lib/capcli CAPCLI_MASTER_KEY=... CAPCLI_VAULT_*=...
+#     capcli up --env sim
+# -> claims head.json (If-Match, fencing old host with 412), restores base_<gen>.db.zst + wal_<gen>/*,
+#    hydrates bundles/ from capcli.db, runs crash sweep, and resumes at exact write_seq
+
 # 5. Remote or local agent exports target and permit (auto-infers scope_key=tenant_acme) and orients (budget-exempt, ≤ 200 tokens)
 export CAPCLI_ENDPOINT="https://127.0.0.1:8443"
 export CAPCLI_PERMIT="cap_agt_9e4c_one_time_secret"
```

---

All **3/3 parts** delivered. Note that in `capcli.demo.md` Step A `#1`, adding `--mirror <uri>` on `init` assumes `init` accepts `--mirror` as an `init`-scoped flag alongside `--env` (matching `capcli.architecture.md` §4.2's rule that per-verb flags live strictly on their verbs).



No—audit caught **6 real gaps** in Parts 1–3 that will bite you in production or on a fresh `git clone`:

1. **Missing closed diagnostic codes (`§4.2`):** `Diagnostic Domains & Codes` is `(Closed)`, leaving `412` fence preemption, mirror I/O failures, and `v1` repo-vs-bucket `instance_id` mismatches (`E_IDENTITY_MISMATCH` was tagged `v2`-only) without valid error codes.
2. **Cold `git clone` lockout (`§1.4`):** `.capcli/private/keys/root.key` is `.gitignore`d. Moving to a new non-Linux host/container without `SO_PEERCRED` locks out root commands unless `CAPCLI_MASTER_KEY` also derives the fallback root `Permit` (or you carry `CAPCLI_PERMIT`).
3. **WAL salt reset corruption on takeover (`§2.1`):** Restoring `base_<gen>.db.zst` + `wal_<gen>/*` and immediately appending locally risks WAL salt/offset divergence across crashes/moves. `up` must run `PRAGMA wal_checkpoint(TRUNCATE)` and cut `base_<gen+1>.db.zst` (`gen + 1`) immediately after takeover replay, plus run a `head.json` heartbeat so an idle displaced laptop halts before serving stale `Admission Gate` / `View` reads.
4. **Missing `--mirror` flag signatures & collision guard (`§4.4`):** `init` and `up` omitted `[--mirror <uri>]`, `init --mirror` lacked an `If-None-Match: *` guard to avoid clobbering an existing bucket, and `up` didn't explicitly handle workspace `System` drift vs DB `active_bundle_sha` (`status --drift`).
5. **`tsconfig.json` IDE path breakage under `CAPCLI_STATE_DIR` (`§3`):** Moving `.capcli/` to `/var/lib/capcli` breaks `./.capcli/public/sdk/` unless `up`/`init` keeps lightweight `sdk/` + `contracts.d.ts` stubs synced in workspace `.capcli/worktree/` (or `./.capcli/public/sdk/`).
6. **Stage 7 anti-cheating on fresh clone (`§5.1`):** Stage 7 must read `<applied_sha>` from `capcli.db`'s `bundles` table if `<state>/public/bundles/` isn't cached yet.

---

### Closure Patch (Apply Alongside Parts 1–3)

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -127,7 +127,7 @@ permits(id, root_id, token_hash, principal, taint, scope_key,
 - **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before dispatch; zero refund on crash.
 - **`principal: human | agent | service`:**
-  - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
+  - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, `CAPCLI_MASTER_KEY`-derived root fallback, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
   - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
   - `service`: internal automation and webhook grants (`taint: clean` or `untrusted`, bound via `webhook_resource`).
@@ -260,6 +260,7 @@ capcli/
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
 `init` writes `.capcli-root` (`instance_id`, optional `mirror` URI, and optional endpoint), `system.manifest` (portable `System` constraints), `<state>/private/instance.json` (synced into `runtime_meta.instance_config_json`), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `<state>/public/sdk/`), `SKILL.md`, and `<state>/` (`CAPCLI_STATE_DIR`, `.gitignore`d); domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
+When `CAPCLI_STATE_DIR` relocates `<state>` outside the repo, `up` and `init` keep lightweight `sdk/` + `contracts.d.ts` files synced in `./.capcli/worktree/` so IDE typechecking works with zero manual setup.
 
 ```text
 workspace/
@@ -330,13 +331,13 @@ Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16
 | Exit | Meaning | `state_modified` |
 |---|---|---|
 | `0` | Committed / read succeeded | `true` or `false` |
 | `2` | Policy / permit / contract / param / verify / queue denial (`policy.*`, `verify.*`, `E_QUEUE_FULL`, `E_DISK_MARGIN`) | `false` |
-| `3` | Static refusal (`E_CAS_DRIFT`, `E_SCHEMA_DRIFT`, `E_ENV_MISMATCH`, `E_BANNED_FLAG`; *v2:* `E_LOCK_CONFLICT`, `E_IDENTITY_MISMATCH`) | `false` |
-| `4` | Handler / store / `Io` runtime failure, rolled back (`worker.*`, `io.*`, `E_TXN_TIMEOUT`, `E_PREFETCH_OVERFLOW`) | `false` |
+| `3` | Static refusal (`E_CAS_DRIFT`, `E_SCHEMA_DRIFT`, `E_ENV_MISMATCH`, `E_BANNED_FLAG`, `E_MIRROR_FENCED`, `E_IDENTITY_MISMATCH`; *v2:* `E_LOCK_CONFLICT`) | `false` |
+| `4` | Handler / store / `Io` runtime failure, rolled back (`worker.*`, `io.*`, `E_TXN_TIMEOUT`, `E_PREFETCH_OVERFLOW`, `E_MIRROR_IO`) | `false` |
 | `5` | Secret leak in handler output or wire scrubber panic | `false` |
 | `6` | Parked at CLI/Governance gate (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`, `E_NEEDS_INPUT`) | `false` |
 
 **Diagnostic Domains & Codes (Closed):**
 - `policy.*` (`E_PERMIT_INVALID`, `E_PERMIT_REVOKED`, `E_BUDGET_EXHAUSTED`, `E_SCOPE_DENIED`, `E_TAINT_REJECTED`, `E_CONTRACT_VIOLATION`, `E_THRASH_COOLDOWN`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_STALE_FENCE`)
 - `verify.*` (`E_VERIFY_COMPILE`, `E_VERIFY_AST`, `E_VERIFY_DETERMINISM`, `E_VERIFY_VIEW`, `E_VERIFY_SCENARIO`, `E_VERIFY_RESOURCE`, `E_VERIFY_SCOPE`)
-- `store.*` (`E_TXN_TIMEOUT`, `E_DISK_MARGIN`, `E_PREFETCH_OVERFLOW`, `E_QUEUE_FULL`, `E_SCHEMA_DRIFT`)
+- `store.*` (`E_TXN_TIMEOUT`, `E_DISK_MARGIN`, `E_PREFETCH_OVERFLOW`, `E_QUEUE_FULL`, `E_SCHEMA_DRIFT`, `E_MIRROR_FENCED`, `E_MIRROR_IO`, `E_IDENTITY_MISMATCH`)
 - `worker.*` (`E_WORKER_CRASH`, `E_WORKER_TIMEOUT`, `E_EGRESS_OVERFLOW`, `E_SECRET_LEAK`)
 - `io.*` (`E_IO_UPSTREAM`, `E_IO_SSRF`, `E_IO_RATE_LIMIT`, `E_IO_AMBIGUOUS`, `E_MISSING_SECRET`)
-- `surface.*` (`E_BANNED_FLAG`, `E_NEEDS_INPUT`), `apply.*` (`E_CAS_DRIFT`, `E_ENV_MISMATCH`, `E_APPROVAL_REQUIRED`; *v2:* `E_LOCK_CONFLICT`), *(v2)* `import.*` (`E_IDENTITY_MISMATCH`)
+- `surface.*` (`E_BANNED_FLAG`, `E_NEEDS_INPUT`), `apply.*` (`E_CAS_DRIFT`, `E_ENV_MISMATCH`, `E_APPROVAL_REQUIRED`; *v2:* `E_LOCK_CONFLICT`)
@@ -347,7 +348,7 @@ Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16
 | Verb | Behavior |
 |---|---|
-| **`init`** | `[--seed]` initializes `.capcli-root` (`instance_id`), `system.manifest`, `.capcli/private/instance.json`, `tsconfig.json`, `.capcli/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (`--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
+| **`init`** | `[--seed] [--mirror <uri>]` initializes `.capcli-root` (`instance_id`, `mirror`), `system.manifest`, `<state>/private/instance.json`, `tsconfig.json`, `<state>/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (when `--mirror` is set, seeds `base_0.db.zst` + `head.json` via `If-None-Match: *`, refusing `exit 3: E_CAS_DRIFT` if mirror already exists; `--seed` materializes starter `Cell` + `View` + scenario). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch] \| [--infer-from-probe <corr>]`. |
@@ -379,7 +380,7 @@ Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16
 6. **Scenarios & Reachability:** Executes `scenarios/*.ts` (under AST purity bans, inheriting `resources/*.ts` `simMock` stubs unless overridden by `mockIo`) with deterministic `advanceClock`/`mockIo`/fault injection; flags unreferenced dead targets/views, unresolved `s.ref()` targets, and near-duplicate `Cell`s (`≥ 0.85` similarity without `supersedes`).
-7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `.capcli/public/bundles/<applied_sha>` (forbids silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, and zero banned flags.
+7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `capcli.db` `bundles` (or hydrated `<state>/public/bundles/<applied_sha>`, forbidding silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, and zero banned flags.
```

Plus two surgical amendments to the **Part 1/2** hunks already provided:

1. **In Part 1/3 (`§2.1` `WalMirror` bullet):** Append:
   > On `up` takeover replay, `Engine` verifies `runtime_meta.instance_id === .capcli-root.instance_id` (`exit 3: E_IDENTITY_MISMATCH`), immediately checkpoints `PRAGMA wal_checkpoint(TRUNCATE)` to upload `base_<gen+1>.db.zst` (`gen + 1`) so new writes start cleanly at WAL offset `0`, and refreshes `head.json` (`If-Match`) on a `5s` heartbeat—halting with `E_MIRROR_FENCED` on `412` or missed heartbeat before serving stale reads or writes.

2. **In Part 2/3 (`§4.4` `up` / `down` row):**
   - Add `[--mirror <uri>]` to `up` CLI signature: `up [--env <dev|sim|prod>] [--mirror <uri>] [--webhook-addr <addr>] [--rpc-addr <addr>]`.
   - Append: `up` serves `capcli.db`'s `active_bundle_sha` even if local Git `System` files are ahead (`status --drift` flags `verify && apply` in `affordances[]`).

With those 6 fixes applied, **every invariant, diagnostic code, CLI flag, recovery edge case, and Day-1 contract is closed.**

