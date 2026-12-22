# `capcli` — Canonical Architecture Specification (v1.0)

> **Status:** Day-1 Canonical Baseline  
> **Scope:** Single-Node Durable State-Transition Engine (`CLI` + `Dispatcher` + `Bun`/`bun:sqlite` + `Pure TypeScript Subprocess SDK`)  
> **Identity:** Userspace durable actor runtime on Bun. Single node. Zero OS-kernel, polyglot, or real-time ambitions.

---

## 0. Core Thesis, Identity & Boundary

Chaos in AI-authored software comes from **untyped shared mutable state, schema drift, ambient side-effect authority, and unbudgeted recursion**. `capcli` eliminates these structurally via pure state reducers, explicit capability grants, and transactional execution logs inside a single SQLite file.

Engineered for two operators:

1. **Autonomous Builders (AX):** A strict CLI/JSON control surface where handlers hold zero ambient authority, edits pass offline verification before cutover, `--slice` isolates source context, and responses expose `can_invoke_now` and `blocking_reasons[]`.
2. **System Stewards (UX):** A governance layer reading the same journal and views—exposing approval gates, instant permit revocation, causal traces, quarantine recovery, and bulk replays without custom admin backends.

### Two Positive Invariants (Self-Enforcing Boundaries)

1. **Execution Invariant (Not an OS):** `capcli` executes pure user functions strictly as short-lived, stateless `stdin → stdout` JSON subprocesses (`stderr` for logs). It holds zero mutable actor memory between turns, creates zero custom IPC descriptors, embeds zero custom VMs, and confines workers per `worker.sandbox` (`required`: deny-default OS sandbox with canary probe; `cooperative`: same-uid child, hygiene only — see Threat Model).
2. **Reality Invariant (Not Physical/Real-Time):** Determinism and ACID guarantees apply strictly inside `capcli.db`. External reality is touched exclusively via asynchronous, coarse non-real-time HTTP(S) request/response `Io` effects and explicit CLI commands. Zero raw TCP/UDP sockets, zero streams, zero local device I/O, zero hard latency deadlines, and zero financial/domain primitives live inside the Engine.

### Operating Loop (`Explore → Crystallize → Sleep`)

1. **Explore:** With zero `Cell`s required upfront, the operator runs `query` and live sandbox `emit io.<resource>.<op>` probes (via `init resource`) tagged with an auto-minted or explicit `--corr`, freezing captured `journal` payloads via `init scaffold --from-corr <corr> --to-mock` and `--to-fixture`.
2. **Crystallize:** Stabilized `corr_id` sequences (`query subsequences`) extract via `init scaffold --from-corr <corr> --to-cell|--to-scenario`; greenfield systems author `cell()` contracts first (`verify --contracts-only`), compile pure TypeScript `Cell`s + `golden: true` fixtures, verify offline, and pin.
3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.

### Dev Loop (`--env dev`)

`--env dev` is a loop mode, not a confirmation shortcut: `--intent` is optional on mutations, `io.*`, and `apply`; the auto-apply matrix applies uniformly; the fast loop is `emit <target> --fixture <name> --dry-run` (hydrate + run + diff, no commit) → `emit <target> --fixture <name>` (commit) → `inspect <turn_id>` (derived remedy on failure).

### Layer Dependency (Strict, Never Fused)

```text
Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, control-plane renderers, @dyffr sync cache, operational views)
    ↓ calls
Governance (verify stages, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
    ↓ gates
Engine     (cells, signals, io_outbox, blobs, applied_bundles, permits, views, journal, WalMirror, subprocess runner, capcli.db)
```

No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) and Daemon-hosted `@dyffr` read-sync state (`<state>/private/surface_sync.db`) ship exclusively in `packages/surface` (`Surface`); `status --caps` and `inspect <cell> --turns` project over `registry.json` × live state × journal through the same `@dyffr` baseline codec, while `inspect <cell>`, `inspect <turn_id>`, and `inspect <corr>` remain static registry/journal drills. The `capcli` implementation ships as eight workspace packages (`packages/protocol`, `packages/contracts`, `packages/sdk`, `packages/client`, `packages/engine`, `packages/governance`, `packages/surface`, `packages/cli`); `@capcli/protocol` and `@capcli/contracts` run on Node `>=18` and Bun `>=1.2.15`, the rest are Bun `>=1.2.15` only. The fat `capcli` bin (local + remote) compiles via `bun build --compile`; the thin `capcli-remote` bin (`@capcli/client`, deps `@capcli/protocol` + `@dyffr/{cli,contracts,mcp}` only) requires `--rpc-addr`/`CAPCLI_ENDPOINT`/`.capcli-root` profile and rejects `init`/`up`. Surface materializes `protocol`/`sdk`/`contracts` sources from its shipped `assets/`; governance ships `assets/ts-lib/` (`lib.*.d.ts` + sha256 manifest, `typescript` exact-pinned). Package exports: `bun` → `src`, `default` → bundled ESM `dist`, `types` → `dist` d.ts with NodeNext specifiers; `@capcli/sdk` `worker` condition → `dist/worker.wire.js`. All packages: `publishConfig.access: public`, repository `capcli/capcli`, `files: dist + src` (+ `assets` for governance/surface), `prepack` clean+build, verified by `verify:pack` (pack + smoke-install outside the monorepo). No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision. `@dyffr/*` is exact-pinned `1.0.0` external scope; `@capcli/contracts` (augmentable app contracts) is distinct from `@dyffr/contracts` (transport/codec); scope unification requires upstream republish; `packages/protocol` is the zero-dependency root contracts package (wire, schema, cell, resource, scenario, system, engine, governance, CLI flag/command SSOT), `packages/contracts` holds solely the five user-augmentable Eden map interfaces (`CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`) shadowed by generated `contracts.d.ts`, and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/surface` consumes `@dyffr/{codec,contracts,merkle,viewsig}` and `packages/cli`/`packages/client` consume `@dyffr/{cli,contracts,mcp}` (zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`) inside the Daemon boundary; `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.

### Threat Model (Two Isolation Zones)

**Adversary:** Buggy or malicious handler code; autonomous agent with workspace write access; prompt-injected untrusted data.

1. **Worker Execution Boundary (per turn):**
   - Engine spawns a cold pre-bundled `.js` worker subprocess via `BUN_BE_BUN=1 <self_exe> run` (`stdin` JSON → `stdout` JSON, `stderr` logs—requiring zero external `bun` install and loading zero host code) with a hard wall timeout (`SIGKILL`), zero network/FS SDK APIs, and static AST purity + determinism double-run checks. AST bans act as static hygiene only.
   - `worker.sandbox: required | cooperative` (instance config; `CAPCLI_WORKER_SANDBOX` tighten-only; default `required` in `prod`, `cooperative` in `dev`/`sim`). `required`: Linux `bwrap` / macOS `sandbox-exec` deny-default + canary probe proving FS/network denial; probe or tooling unavailable refuses with `E_SANDBOX_UNAVAILABLE`, never a silent fallback. `cooperative`: same-uid child, scrubbed env, temp cwd, `--smol --no-install` — not isolation. Descriptor/scenario staged-code execution refuses under `prod`/`required` until a staged-tree sandbox exists. Cold worker per turn is the isolation/determinism invariant; no warm pool. Worker bundle ceiling `MAX_WORKER_BUNDLE_BYTES = 65536`.
2. **Coding Agent Workspace Boundary:**
   - Agents edit in ephemeral **Git worktrees** under an unprivileged `agent` UID.
   - `CAPCLI_STATE_DIR` overrides the `.capcli/` root (defaulting to `./.capcli`; recommended on local container NVMe/tmpfs outside Git bind mounts so SQLite `-wal`/`-shm` avoid VirtioFS/NFS locking bugs and UID collisions).
   - `<state>/private/` (`capcli.db`, `keys/`, `snapshots/`, host secret store) is `0700` owned by `capcli` UID and **never readable by `agent` UID**.
   - `<state>/public/` (`bundles/` local cache hydrated from `capcli.db`, `sdk/`, `capcli.sock`) is `0755` owned by `capcli` UID, read-only to `agent` UID (`capcli.sock` is `0666` host-managed for local `unix://`).
   - All operational verbs route via `RpcTransport` (`unix://`, `ssh://`, or `https://`); loopback/unix RPC is plaintext by default, non-loopback requires TLS (`--rpc-tls-cert`/`--rpc-tls-key`, `--rpc-tls-ca` = mTLS) + bearer or explicit `--rpc-allow-plaintext-nonloopback`; `Origin` is rejected and `Host` validated; webhook/`/metrics` are loopback-or-bearer, resolved by `CAPCLI_ENDPOINT` → `--env` endpoint profile → local `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), and authenticated server-side via `Permit` token (`token_hash`), SSH identity, or mTLS cert (with Linux `SO_PEERCRED` pinning shared-host `unix://` connections; single-tenant containers authenticate via bearer/mTLS without multi-UID host friction). `VaultRef`s (`vault://*`) resolve declaratively from env/mounted secret files (`CAPCLI_SECRET_*` / `/run/secrets/*`) or host secret store; backend `aes256gcm` encrypts at rest (AES-256-GCM; key `CAPCLI_VAULT_KEY` or `private/keys/vault.key`, `CAPCLI_VAULT_KEY_PREVIOUS` rotation, plaintext migrates on first read, encrypted-without-key is a hard error, no external KMS). `init worktree --slice <cell>` syncs `@capcli/sdk` and `contracts.d.ts` over RPC into `.capcli/worktree/`; client CLI walks `<worktree>` via `lstat`/`O_NOFOLLOW` (rejecting symlinks, hardlinks, and escapes) and streams a bounded `{ relative_path -> bytes }` bundle over RPC, which the Daemon validates for normalized paths into an ephemeral `0700` staging dir without reading the caller's filesystem or loading user code into Daemon processes.

**Authority Rule:** Harness markers (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CURSOR_AGENT`, etc.) and AST lints are metadata/hygiene only. Authority derives exclusively from the `Permit` verified server-side in the Dispatcher.

---

## 1. The Five Primitives (+ Turn Journal)

*(Strictly 5 orthogonal primitives: `Cell`, `Signal`, `Effect`, `Permit`, `View`—recorded atomically in `journal`.)*

### 1.1 `Cell` (Pure Bounded-State Reducer / Virtual Actor)

```text
handle(state, signal, prefetched_views, ctx{ts, uuid(), scope_key, taint, corr_id, epoch, partition_key})
  → Effect[]
```

- **Subprocess ABI & Pre-Bundled Execution:** Synchronous handler receives one strict JCS-canonicalized JSON envelope on `stdin`, emits `Effect[]` JSON on `stdout`, and logs to `stderr`. A zero-dependency strict JCS serializer explicitly rejects `undefined` values/elements, `NaN`, `Infinity`, `BigInt`, and `-0` (never silently strips or coerces; generated `tsconfig.json` enforces `"exactOptionalPropertyTypes": true` and `"noUncheckedIndexedAccess": true`). Workers execute pre-bundled single-file `.js` artifacts emitted by `Bun.build` at `verify`/`apply` via `BUN_BE_BUN=1`—zero runtime TypeScript transpilation, zero `node_modules` resolution, and zero runtime validation or JIT schema compilers (`new Function`/`eval`, `zod`, `typebox`, `ajv`) inside cold workers.
- **Type-Safe Fluent Chain SDK & Static `s.*` DSL:** TypeScript-only immutable builder (`cell(id).doc(...).summary(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`); `.doc(text)` is required — builder throws if absent; `.summary(text)` is optional — using shallow `CellBuilder<TMode, TState, TMessages>` generics and explicit `isolatedDeclarations`-compatible return types progressively narrows `state`, `ctx.taint`, `ctx.self()`, `ctx.mutate` availability (`never` when `stateless`), and `ctx.send`/`ctx.io` target literals from one definition, exporting `{ manifest, handle, fixtures, upcastState?, upcastSignal? }`. Handler callbacks return `(Effect | Effect[] | false | null | undefined)[]` compacted into strict `Effect[]` by `.build()`, eliminating conditional spread noise. `s.*` (`string`, `int`, `number`, `boolean`, `enum`, `literal`, `array`, `object`, `ref`, `ioReply`, `optional`, `nullable`, `.index()`, `.pii()`, `.secret()`, `.volatile()`, `.noise()`, `.doc()`) is a zero-dependency static JSON Schema dictionary + phantom TS type carrier hardcoding `additionalProperties: false` and ontological/privacy/sync metadata (`@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, `doc`)—zero runtime parsing in workers; schema validation executes strictly in Engine/Governance via zero-codegen JSON Schema evaluation. The `partitioned(by)` literal is carried in the builder type: `.build()` is `never` unless the state schema or at least one message payload schema declares the `by` field. Compile-time types are non-authoritative ergonomics; `verify` and Engine remain the sole enforcement boundary, including the graph check for partition keys the static type cannot prove.
- **Cross-Cell "Eden" Contracts:** `verify --contracts-only` writes a worktree-local `.capcli/worktree/contracts.d.ts` shadow (resolved first in `tsconfig.json` `paths`), while full `verify` emits bundle-scoped `contracts.d.ts` inside `.capcli/public/bundles/<sha>/` and `apply` / `init resource` promote it to `.capcli/public/sdk/contracts.d.ts` (and return updated declarations over RPC to client worktrees). Multi-cell systems type-check across Cells locally before cutover with zero cross-cell imports and zero multi-worktree overwrite races.
- **Purity:** Handlers are synchronous (`async`/`Promise` forbidden). SDK bans global clock + RNG (`Date.now`, `Math.random`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`, no-arg `new Date()`). `ctx.ts` is an immutable scalar (`max(host_now, cell.last_ts)`). `ctx.uuid()` = deterministic UUIDv5 derived from `HMAC-SHA256(permit_id, canonicalizeJcs([signal_id, op_seq]))` via `deriveTurnUuidCore` in `@capcli/protocol`, backed by `Bun.CryptoHasher` inside `packages/sdk/src/crypto.adapter.ts` (Bun worker runtime).
- **AST Bans at Verify:** Dynamic imports, bare package imports outside `@capcli/sdk` and type-only `@capcli/protocol` / `@capcli/contracts` (zero `node_modules` leakage), `as` type assertions (except `as const`), dynamic `cell()` builder control flow (loops/branches/computed keys), middleware/plugin hooks (`.use()`, `.derive()`, `.resolve()`), `eval`/`new Function`, `async`/`Promise`/timers (`setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`), `process.*`, `globalThis`, `Bun.*` I/O globals (`Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.serve`, `Bun.connect`), `node:*`, `fetch`, `WebSocket`, sleep/busy-wait loops, sockets, FS calls, reactive listeners, and relative imports escaping `cells/<id>/` (except verified `lib/`).
- **Authoring Formats & Shared Code:**
  - Single-file: `cells/<id>.ts` exporting `{ manifest, handle, fixtures }` via `cell(...).build()` (or direct exports).
  - Flat directory: `cells/<id>/` (`index.ts` calling `cell(...).build()`, split pure files in `src/`, and `fixtures/`). Nested sub-cells and separate hand-maintained `cell.manifest` JSON files forbidden.
  - `lib/`: Pure stateless helpers governed by the exact same AST bans **and** structural ceilings (`≤ 300` LOC/file, `≤ 1,500` total `lib/` LOC) so logic cannot escape `Cell` bounds.
- **One Storage Model (`JSON` + Expression Indexes):**
  - Stateful `Cell` partitions (`partitioned(partition_by, opts?)` or `singleton` with `partition_key = '_singleton'`) store one closed-schema JSON document (`additionalProperties: false`) in `cells` keyed by `(cell_type, scope_key, partition_key)` with a monotonic `state_epoch` and `taint ('clean' | 'untrusted')` (`schema_ver` starts at `1`). `concurrency: stateless` `Cell`s own no `cells` row, use `partition_key = '_stateless'` for `signals` / `journal`, receive `state = null`, and cannot emit `Mutate` (enforced at `verify`).
  - Multi-row invariants lift `partition_key` to the invariant boundary (e.g., `ledger_id`) inside one JSON document.
  - Fast relational lookups declare inline `.index()` tags on `s.*` fields or typed field-path tuples inside `.state(schema, (st) => st.index([...]))` (zero manual index names; extracted into `manifest.indexes[]`, capped at `max_indexes`). During `apply`, Engine reconciles partial SQLite expression indexes (`CREATE INDEX IF NOT EXISTS idx_cell_<cell>_<hash> ON cells(scope_key, json_extract(json_state, ...)) WHERE cell_type = '<cell>' AND deleted_at IS NULL;` and drops stale `idx_cell_<cell>_*`) queried via `View`s.
  - `@pii`, `@secret`, `@volatile`, `@noise`, `@ref`, and `.doc()` schema annotations drive redaction, synthesis, semantic fence projection (`π_sync` vs `π_render`), and code-derived ontology generation uniformly.
- **Manifest & Lifecycle:**
  - The extracted `manifest` derives `schema_ver` (`1 + upcasters.length`; `> 1` requires complete `1..schema_ver-1` `upcast` steps in `.state()` and per-message `upcast` for every message whose schema changed), `concurrency` (`stateless | partitioned(partition_by) | singleton`), `retired?: boolean`, `doc: string` (required), `summary?: string` (from `.summary(text)` when declared — `≤ 60` chars, else first sentence of `.doc()`), `indexes[]`, `messages` (`schema`, `prefetch?` as `View` + param bindings from `(signal.payload, state)` with `:scope_key` injected exclusively from `ctx.scopeKey` and exposing `views.<k>.fence()`, `require_clean?`, `require_right?`, `transitions?`), `subscribes` (topic map declaring `{ schema, requireClean?, transitions?, handle }`), `required_rights[]`, `turn_budget_ceiling?` (per-`corr_id` recursion cap, wired from `CellManifest.limits` through `RegistryCellEntry` to `EngineRegistryCell`). `lifecycle: ephemeral`, `wire_bytes_ceiling`, and `on_max_attempts` are cut from v1. Declared `transitions` (`['null' | status, next_status]`) are runtime-enforced by `Engine` at turn commit.
  - `.state(schema, st => st.upcast(...))` and `.messages({ msg: { ..., upcast } })` emit pure `upcastState` and `upcastSignal` exports (subject to AST purity bans) that upgrade persisted `cells` and queued `signals` during `apply`: `apply` pauses `up` dispatch, evaluates batched transforms in cold `BUN_BE_BUN=1` subprocesses outside the SQLite write lock, and commits all upgraded rows atomically inside `< 50 ms` `BEGIN IMMEDIATE` CAS (asserting unchanged `state_epoch`).
  - `partition_key` forbids `:`. Cells auto-hydrate lazily; initialization invariants belong in state schema.
  - **Anti-Bloat Ceilings:** `≤ 10` handled message types, `≤ 10` AST cyclomatic complexity per handler, `≤ 65536` bytes pre-bundled worker `.js` per `Cell`, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` declared outbound `required_rights`.
  - **Workflow Suspension & Approvals:** Sagas and human gates live in explicit `Cell` state + scheduled `Send(..., deliver_at)` timeouts + `Cancel` + `expected_epoch`/`view_fence` CAS. The SDK ships pure `ctx.awaitIo()` and `ctx.awaitSend()` with declarative timeout slots (`timeoutSlot`) so state transitions out of timed phases require explicit settlement or cancellation, and `f.turn({ schemaVer })` fixtures replay seamlessly through `upcastState`/`upcastSignal`.

### 1.2 `Signal` (Unified Causal Message)

**17 fields, frozen (`reply_to` lives on `Effect.Send` / `io_outbox` only; `target_cell` + `audit_meta_json` live on `signals`):**

| Field | Purpose |
|---|---|
| `id` | Signal identity |
| `target` | Route (`<cell>[:<partition_key>].<msg>`, `topic.<name>`, or `io.<resource>.<op>`); if `:<partition_key>` omitted on a partitioned `Cell`, resolved from `payload[manifest.partition_by]`. `topic.<name>` is internal-only: `Send` effects fan out to `subscribes` handlers, and external `emit topic.<name>` is rejected with `exit 1: E_CONTRACT_VIOLATION` naming the internal-only rule. Externally invocable domain actions are direct `Cell` messages (escrow: `escrow_order:<order_id>.fraud_flagged { order_id, reason }`, `require_clean: true`, `require_right: 'approve:escrow.fraud'`, settling a captured/awaiting order to `disputed` with Stripe refund/cancel + `ledger.refund`/`ledger.release`; fraud on a nonexistent order dead-letters `unknown_order`, on a `disputed` order `already_disputed`, on a `failed` order `invalid_fraud_state`; the `topic.fraud_flagged` subscription remains for internal fan-out). Partition keys are dot-separated `[A-Za-z0-9_-]+` segments, at most 128 characters (slash, colon, `..`, leading/trailing dot, whitespace, control and bidi-override characters reject `E_CONTRACT_VIOLATION`); schema `string` fields reject NUL, non-whitespace C0 controls, DEL, and bidi-override characters at admission |
| `payload_ref` | Payload or `blob://sha256` |
| `permit_id` | Edge/origin `Permit` identity |
| `root_id` | Originating `root_id` for budget-pool attribution |
| `scope_key` | First-class tenant/isolation partition key |
| `corr_id` | Causal correlation ID (auto-minted on root `emit` when omitted) |
| `causation_id` | Causal parent |
| `target_cell` | Subscriber cell ID for `topic.*` fan-out (`null` for direct commands) |
| `audit_meta_json` | Optional opaque UX/session/intent metadata copied to `journal` |
| `cancel_key` | Optional deterministic `Cell` key (`ctx.uuid()`) matched by `Cancel` |
| `deliver_at` | Coarse earliest-eligible dispatch time (non-real-time; handles timers, retries, `429` backoff, *v2* declarative crons) |
| `idempotency_key` | Per-invocation unique key (`HMAC(permit_id, invocation_uuid)`); explicit `--dedup-key` overrides for cross-call dedup |
| `priority` | `CONTROL \| OPS \| WORK` |
| `schema_ver` | Message schema version (`≥ 1`) |
| `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate (internal `Cell`s pass `expected_epoch` / `view_fence` via `ctx.send` CAS; CLI/MCP `--expected-epoch` binds `expected_epoch` directly, while `--if-state` / `_sync.if_state` validates scoped View fences natively via `@dyffr/viewsig` + scoped View re-evaluation in Surface before passing narrowed `scope_key` to `admitSignal`) |
| `taint` | Effective provenance (`clean \| untrusted`) propagated monotonically from `Permit` / `cells.taint` |

Unique index `idx_signals_dedup` on `signals(scope_key, target, idempotency_key)` enforces per-scope target idempotency (no separate `dedup_keys` table). Child `Send`s and `Io` replies inherit `root_id`, `scope_key`, and monotonic `taint`, authorize against the emitting `Cell`'s verified `manifest.required_rights` (never requiring callers to hold downstream rights), and debit continuation turns (`causation_id` set: child `Send`s, `Io` replies, saga timers, topic fan-out) against the root pool only, so an admitted saga never stalls on leaf `Permit` exhaustion/expiry; leaf budget and expiry gate external initiation only, root revocation still cancels everything, and the per-`corr_id` `turn_budget_ceiling` bounds total saga turns. Cross-scope `Send` requires root `Permit.scope_key = '*'`. `Cell`s pass `blob://sha256` opaquely while CLI/`Io` stream bytes directly to/from SQLite `blobs` so worker `stdin → stdout` stays compact JSON.

Optional opaque audit metadata (`audit_meta_json`) passed by `Surface`/`Governance` records directly to `journal.audit_meta_json`; `Engine` never inspects, validates, or requires UX/skill/harness keys.

### 1.3 `Effect` (Closed Commit Result — 5 Effects, Frozen)

Every `Cell` turn returns an ordered array drawn strictly from 5 closed variants executed atomically inside one `BEGIN IMMEDIATE`:

| Effect | Commit Semantics |
|---|---|
| `Mutate(next_state \| delete)` | Writes `cells.json_state`, stamps `cells.taint` (`untrusted` if `ctx.taint === 'untrusted'`, or `'clean'` on `clean` `require_clean` sanitization), and bumps `state_epoch` (or sets `deleted_at` tombstone) |
| `Send(target, payload, deliver_at?, reply_to?, cancel_key?, dedup_key?)` | Enqueues child `Signal`(s) (1:1 command, optionally scoped via SDK `{ partitionKey }`, or 1:N `subscribes` fan-out) |
| `Cancel(cancel_key \| self_corr_id)` | Cancels queued `Signal`s strictly within the emitting `(cell_type, scope_key, partition_key)` matching `cancel_key` or `corr_id` (`status = 'cancelled'`) |
| `Io(resource_id, op, request, reply_to)` | Stages async HTTP(S) request into `io_outbox`; Host executes outside DB txn and posts canonical closed reply `{ ok, data?, error_code?, http_status? }` to `reply_to` |
| `Fail(terminal_reason)` | Skips retries, settles turn immediately to `dlq` |

**Contract Enforcement:** Commit fails (`exit 1: E_CONTRACT_VIOLATION`) unless `executed_rights ⊆ manifest.required_rights`. Edge ingress checks `Permit.rights[]` against the ingress target only. `Send` targeting `ctx.self(<msg>)` on the same `(cell_type, scope_key, partition_key)` instance is implicitly self-authorized and omitted from `required_rights`.

### 1.4 `Permit` (Unified Authority Token)

Credentials (`root.key`, `agent.key`, webhook HMAC secrets) authenticate at the Daemon Edge and bind to a `Permit` row:

```sql
permits(id, root_id, token_hash, principal, taint, scope_key,
        rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)
```

- **Flat Pool (Depth ≤ 1 from Root):** `root_id = id` for roots, `root_id = <root>` for attenuated leaves. Leaves share their root's `turn_budget` pool (`1 unit = 1 turn or 1 Io request`). Pre-debited before worker spawn (external initiation debits leaf + root; continuations debit root only); `engine_fault` post-debit refunds the debited pool, while `caller` pre-turn faults never debit and never quarantine cells. A `--turn-budget 1` checkout therefore captures: the leaf pays initiation, the root pool pays saga continuations. Escrow `checkout_submitted` retry with the same buyer/gross is an idempotent resume (re-drives reserve/intent/capture from the stranded stage, re-sends `ledger.commit` when captured, no-ops at the approval gate); a different buyer/gross or a `failed`/`disputed` order dead-letters `duplicate_checkout_init`.
- **`principal: human | agent | service`:**
  - `human`: authenticated via explicit root `--permit <token>`, verified mTLS/SSH identity, `CAPCLI_MASTER_KEY`-derived root fallback, local `root.key` (`0600` `capcli` UID), or local `unix://` Linux `SO_PEERCRED` host-UID match (never an unverified client-claimed TTY); clean taint; clears `approve:*` rights and `pending_applies`.
  - `agent`: authenticated via `agent.key` (one distinct `permit_id` + sandbox `--scope-key` per parallel session); bounded `turn_budget`, `max_pending_applies` per `root_id` (default 3), mandatory `--intent` on `prod` mutations, external `io.*`, and `apply`.
  - `service`: internal automation and webhook grants (`taint: clean` or `untrusted`, bound via `webhook_resource`).
- **Credential Separation:** `permit grant` creates a row identified by `permit_id` (`perm_*`) and emits a one-time secret bearer `token` stored exclusively as `token_hash` (SHA-256) inside `capcli.db`—so existing `CAPCLI_PERMIT` tokens continue working automatically after restore on any machine without re-provisioning. `--permit <token>` / `CAPCLI_PERMIT` authenticates against `token_hash`; `permit inspect|revoke` addresses rows by `permit_id`. Bearer `token`s are never re-emitted in `status`, `inspect`, `journal`.
- **`rights[]` (Single Grant Grammar):** Covers all actions uniformly: `emit:<cell>[.<msg>]`, `view:<id>` (including `view:drift` and `view:resource:<id>`), `io:<resource_id>[.<op>]`, `approve:<gate>`, `verify`, `apply`, and `blob:put` (scoped wildcards `emit:*`/`io:*`/`view:*`/`approve:*` and suffix `.*` supported; bare `*` is the internal root `Permit` right only and is rejected at `permit grant`; unknown rights reject at grant against the active registry, or pre-apply against the latest verified staged bundle registry (bootstrap order: `verify`, then `permit grant`, then `apply`; with neither active nor staged registry only static rights `verify`/`apply`/`blob:put`, scoped wildcards, and default views are grantable) and empty rights reject; gates both `pending_applies` and inbound `Cell` messages declaring `require_right: 'approve:<gate>'`, denying missing rights with `exit 1: E_PERMISSION_DENIED` naming the missing right). `emit:topic.<name>` exists only in a `Cell` manifest's declared outbound `required_rights` for internal `Send` fan-out; no `Permit` right makes external topic emission admissible. Zero `secret:*` rights exist on `Permit`s or `Cell`s; `io:<resource_id>.<op>` authorizes Engine `Io` credential attachment internally.
- **`requireRight` Replacement:** A message declaring `requireRight: '<right>'` replaces the derived ingress right `emit:<cell>.<msg>` entirely: admission checks `<right>` only, so holding `emit:<cell>.*` without `<right>` is denied (`exit 1: E_PERMISSION_DENIED`, missing right named) and holding `<right>` alone admits. Messages without `requireRight` check the derived `emit:<cell>.<msg>`. Escrow bindings: `escrow_order.steward_approved` → `approve:escrow.high_value`, `escrow_order.fraud_flagged` → `approve:escrow.fraud`, `risk_policy.configure` / `risk_policy.reset` → `approve:escrow.policy` (an `emit:risk_policy.*`-only agent is denied; a clean steward `Permit` holding `approve:escrow.policy` configures/resets the singleton, reflected in `view:risk_policy_current`, reset tombstoning to the empty/default view). Escrow checkout law: `merchant_id` is a non-empty `[A-Za-z0-9_-]{1,128}` id, merchant entries are unique, every `bps > 0`, and `bps` sums to `10000`; `buyer_account_id` follows the same id grammar and `buyer_email` is a single-`@` address with non-empty sides and no whitespace/control/bidi characters (violations dead-letter `invalid_checkout_amounts`/`invalid_checkout_input`). Rounding law: `net_pool = floor(gross_cents * 9500 / 10000)` at the 500 bps platform fee, each non-last merchant share is `floor(net_pool * bps / 10000)`, the last merchant receives `net_pool - allocated`, and `fee = gross_cents - net_pool`, so `sum(share_cents) + fee == gross_cents` exactly (101c splits 95 + fee 6; 1c splits 0 + fee 1).
- **`taint: clean | untrusted`:** Inbound webhooks resolve to a narrow `Permit` stamped `untrusted`. Any message target marked `require_clean: true` rejects `untrusted` Signals at Pre-Turn Gate (`exit 1: E_TAINT_REJECTED`); `untrusted` `Mutate` marks `cells.taint = 'untrusted'`, forcing `ctx.taint = 'untrusted'` on subsequent turns until a `clean` `Permit` executes a `require_clean: true` message that commits `Mutate` (resetting `cells.taint = 'clean'`).
- **Scope Narrowing:** Initial root `Permit` from `init` holds `scope_key = '*'`. When `Permit.scope_key !== '*'`, CLI auto-defaults `--scope-key` to `Permit.scope_key`; explicit `--scope-key` may only narrow `Permit.scope_key` (`exit 1: E_SCOPE_DENIED` otherwise).
- **O(1) Revocation:** Setting `permits.revoked_at` immediately invalidates the root and all leaves; queued ingress/leaf `Signal`s settle as `cancelled_revoked` (in-flight `Io` replies and `Cell` continuation timers remain governed by `root_id` revocation).

### 1.5 `View` (Unified Scoped Read-Only Projection) & Static Registry

- **One Read Engine:** Parameterized `views/*.sql` files executed on a dedicated `bun:sqlite` `{ readonly: true }` connection pool and validated at `verify` via a single-statement `SELECT`/`WITH` SQL parser/tokenizer whitelist (blocks writes, `ATTACH`, `PRAGMA`, DDL, `load_extension`, `readfile`, `writefile`, `random`, `randomblob`, `zeroblob`, `sqlite_compileoption_*`, multi-statement SQL). Non-pagination named SQL params are **required** (`exit 1` if omitted) unless annotated `-- @optional <param>` (bound to `null`); `:cursor` (and `:cursor_priority` when `-- @priority` is declared) auto-bind to `null`. Probes `LIMIT :limit` using `effective_limit + 1` (default `max_view_rows = 200`), popping the extra row to set `pagination.has_more` accurately without rewriting SQL. Caller-supplied `params.limit` is validated to `1..200` and rejected outside that range, never clamped; `inspect --limit` above `200` is likewise rejected.
- **Mandatory `:scope_key` Binding:** Overwritten unconditionally at `PREPARE` time from `Permit`/`ctx.scopeKey` (`(:scope_key = '*' OR scope_key = :scope_key)`, ignoring any `scope_key` inside caller JSON params) against indexed `scope_key` columns across `cells`, `signals`, `io_outbox`, `blob_refs`, and `journal` (`'*'` restricted to root admin `Permit`).
- **Keyed Row Identity:** `views/*.sql` declare a unique `-- @key <col>` matching `ORDER BY`, optional `-- @cell <cell>` (`key_cell`), optional `-- @priority <col>` (must lead `ORDER BY` over non-`@volatile`, non-`@noise` columns with composite `:cursor_priority, :cursor` keyset pagination), optional `-- @optional <csv>`, and optional `-- @fence-cols <csv>` (default: all semantic columns). Surface implicitly includes `@fence-cols` whenever `--fields` targets a fence-capable `View` so token-capped reads never trip `E_FIELD_MASKED`. `verify` `view_proof` walks SQL projection expressions and aliases: any expression referencing a `@secret` source field fails `E_VERIFY_VIEW`, any expression referencing `state_epoch`/`last_ts` inherits `@volatile`, and `registry.json` records the closed ordered column schema (type, class, `key`, `priority`).
- **Three Call Sites, One Engine:** Serves CLI `query`, `Surface` default operational views (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`), and `Cell` `prefetch[]` (`prefetch[]` always receives raw unprojected `View` rows).
- **Uniform Provenance Envelope:** Returns `{ items, pagination: { has_more, next_cursor }, view_sha256, result_sha256, read_epoch, stale_snapshot? }`, where `result_sha256` is strictly Engine's internal `Cell.view_fence` semantic JCS SHA-256 digest (never exposed in external `@dyffr` tokens), and `read_epoch` is the monotonic `runtime_meta.write_seq` at read time. `Engine` holds zero `@dyffr` cache tables or `view_cas` state.
- **Static Registry & Hash Lattice (Code-Derived Ontology):** `verify` materializes immutable `<state>/public/bundles/<bundle_sha256>/` (`registry.json` containing closed schemas, `View` key/priority/field-class metadata, behavioral `send`/`Io` DAG edges, `@ref` entity-relationship edges, declared `transitions` + observed fixture state edges, and `<60`-token `.doc()` summaries; pre-bundled `.js` Cell artifacts; bundle-scoped `contracts.d.ts`; live health queried at read time via `View`s). `apply` persists the verified `Bundle` inside `capcli.db` (`applied_bundles` table) atomically with `active_bundle_sha`, treating `<state>/public/bundles/<sha>/` as an ephemeral cache auto-hydrated on `up`. `bundle_sha256` covers canonical `System` artifacts (`system.manifest`, `lib/`, `cells/`, `resources/*.ts`, `views/`), strictly excluding `Instance` deployment configuration (`instance.json`). Bundles carry an Ed25519-signed manifest over cells/views/contracts/registry/`vault_refs`; unsigned is rejected by default (`CAPCLI_ALLOW_UNSIGNED_BUNDLE=1` opt-in is audited and re-signs on apply; `CAPCLI_BUNDLE_PUBKEY` pin, `CAPCLI_BUNDLE_SIGNING_KEY`, local `private/keys/bundle-signing.key`; no PKI/key-custody service). Archive v2 enforces caps; legacy v1 archives stay readable, unsigned bundles still rejected at the signing layer. View SQL is canonical emission from the proven AST, re-proven at `apply`; `pending_applies` is root-only under any view id; whole-JSON column projection is denied. `snapshot_sha256` applies solely to exported `Snapshot`s.

---

## 2. Storage, Execution & Lifecycle

### 2.1 One File: `capcli.db`

All ACID runtime state lives in **one SQLite file** at `<state>/private/capcli.db` accessed via native `bun:sqlite` (`WAL`, `synchronous=FULL`, hard 50 ms `BEGIN IMMEDIATE` txn ceiling; `View` reads use isolated `{ readonly: true }` connections). When `mirror` is `none`, `Engine` runs periodic `PASSIVE`/`TRUNCATE` checkpoints; when `mirror` is active (`s3://...`), `bootDaemonStore` executes `PRAGMA wal_autocheckpoint = 0` and owns WAL checkpoints directly (`WalMirror`, serialized under `withMirrorLock`). S3 credentials & region resolve from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`, `AWS_REGION`/`AWS_DEFAULT_REGION` (default `us-east-1`), and optional `AWS_ENDPOINT_URL_S3`/`S3_ENDPOINT`.

| Table | Purpose & Closed Statuses |
|---|---|
| `cells` | `PRIMARY KEY (cell_type, scope_key, partition_key)` — `(schema_ver, state_epoch, taint [clean\|untrusted], json_state, status [active\|paused\|quarantined\|retired\|deleted], paused_until, retired_at, deleted_at, last_ts)` + expression indexes |
| `signals` | `(id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, audit_meta_json, taint, attempts, leased_until, status [queued\|leased\|committed\|cancelled\|cancelled_revoked\|expired\|dlq\|ambiguous])` + unique index `idx_signals_dedup` on `(scope_key, target, idempotency_key)`. Atomic claim via `UPDATE ... RETURNING *`. |
| `io_outbox` | `(id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, leased_until, http_status, error_code, created_at, status [pending\|in_flight\|done\|ambiguous\|failed])` |
| `blobs` | `(sha256, bytes, mime, created_at)` — strictly in SQLite (`max_upload_bytes: 10 MB`, `allowed_mime`). Zero filesystem blob files. |
| `blob_refs` | `(sha256, scope_key, ref_kind, ref_id)` |
| `applied_bundles` | `(bundle_sha256 PRIMARY KEY, registry_json, contracts_dts, artifacts_zst, created_at)` — `registry_json` embeds canonical `limits` and `blobs` from `system.manifest` (hashed into `bundle_sha256`, enforced at runtime). Immutable verified `Bundle` bytes committed on `apply` for self-contained cold hydration. |
| `permits` | `(id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at)` |
| `journal` | `(seq, turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json?, prefetched_json?, ctx_ts, outcome [committed\|denied\|cell_fault\|engine_fault\|cancelled\|cancelled_revoked\|dlq\|expired\|ambiguous], duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts)` |
| `pending_applies` | `(id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status [pending\|approved\|rejected\|expired])` — Root-only governance table (no `scope_key` column; requires `scope_key = '*'`); writes do not increment `runtime_meta.write_seq`. |
| `runtime_meta` | `(id = 1, instance_id TEXT, write_seq INTEGER, active_bundle_sha TEXT, instance_config_json TEXT, mirror_epoch INTEGER, mirror_gen INTEGER)` — Immutable UUID `instance_id`, non-secret `Instance` config, active bundle/mirror pointers, and monotonic `write_seq` incremented on every Engine write txn. |
| `edit_locks` | *(v2 only; v1 = bundle CAS)* |

- **Native Agnostic `WalMirror` (`none | s3://...` over the pinned HTTPS transport + SigV4):** Requires zero sidecar binaries or scripts. Shipping stops at committed-frame boundaries; `head.json` records per-chunk sha256; writes are fenced conditional PUTs; claim verifies chunk hashes, WAL salt/checksum chain, DB integrity, and instance identity before the epoch CAS; salt mismatch triggers checkpoint resync. Corrupt surface sync cache is quarantined + rebuilt with a typed outcome and log record (`allowRebuild: false` fails closed). The bucket stores one CAS pointer `head.json` (`{ epoch, holder_id, gen, wal_bytes, base_key, heartbeat_ts }`, updated strictly via S3 conditional `PUT If-Match: <etag>`), generation snapshots `base_<gen>.db.zst`, and sequential `-wal` byte segments `wal_<gen>/<seq>.chunk`. `Engine` ships appended WAL chunks (default async ~100ms batch; `mirror_sync: true` blocks every commit on `head.json` `PUT` for zero-RPO), and cuts `base_<gen+1>.db.zst` cleanly via `PRAGMA wal_checkpoint(TRUNCATE)` when `wal_bytes` hits threshold. Any displaced node receiving HTTP `412 Precondition Failed` on `head.json` halts dispatch immediately—preventing split-brain across machines/containers without manual stop ceremonies. On `up` takeover replay, `Engine` verifies `runtime_meta.instance_id === .capcli-root.instance_id` (`exit 1: E_IDENTITY_MISMATCH`), immediately checkpoints `PRAGMA wal_checkpoint(TRUNCATE)` to upload `base_<gen+1>.db.zst` (`gen + 1`) so new writes start cleanly at WAL offset `0`, and refreshes `head.json` (`If-Match`) on a `5s` heartbeat—halting with `E_MIRROR_FENCED` on `412` or missed heartbeat before serving stale reads or writes.
- **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 1`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
- **Journal Indexes (boot-time, `CREATE INDEX IF NOT EXISTS`):** `idx_journal_cell_ingest ON journal(cell_type, ingest_ts)`, `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)`, `idx_journal_permit_ingest ON journal(permit_id, ingest_ts)`, and `idx_journal_session_ingest ON journal(json_extract(audit_meta_json, '$.session_id'), ingest_ts)` — required so `inspect <cell> --turns`, `<permit_id> --turns`, `inspect session:<id>`, and `projectObservedTransitions` (`GROUP BY state_diff_json` filtered by `cell_type` + `outcome = 'committed'`) stay O(log n) under the 50 ms txn ceiling.
- **Substrate, Environment Pin & Sweep:** Schema v2 (`PRAGMA user_version`); ordered migration steps with pre-migration backup, boot schema-fingerprint assertion, foreign/future/downgrade refusal (`exit 1: E_SCHEMA_DRIFT`), no stamp-on-open. Each `Instance` DB pins one environment (`dev | sim | prod`) in `runtime_meta.instance_config_json` (hydrated from `instance.json`/env on init/override); `--env` mismatches fail `exit 1: E_ENV_MISMATCH`. Per-target/global queue limits (`exit 1: E_QUEUE_FULL`). **DLQ: 1,000 items / 30 days / FIFO.** Terminal `signals` (`committed`, `cancelled`, `cancelled_revoked`, `expired`) and `io_outbox` (`done`, `failed`) sweep after 24h; `journal` retains a hot window (`max_journal_hot_days`: 30d / `max_journal_bytes`) in `capcli.db` while sealed ranges archive to `<state>/private/archive/` (or `mirror` archive prefix before deleting local rows when `mirror` is active; `journal_archive_mode: disabled` skips deletion and sizes `capcli.db` to RTO).

### 2.2 Blobs: Bytes + Refs

- Content-addressed bytes stored strictly in `blobs` inside `capcli.db` (`max_upload_bytes: 10 MB`, `allowed_mime` whitelist).
- `blob_refs` tracks per-`scope_key` ownership; cross-scope queries return uniform not-found (`strict_blob_isolation` disables cross-scope byte dedup).
- GC deletes rows from `blobs` when `blob_refs` count = 0 and `gc_grace_ms = 300_000` elapsed. Reachability roots: active `cells`, queued/leased `signals`, `pending` `io_outbox`, and pinned `journal` fixtures.

### 2.3 One Lifecycle Owner

One module owns: tombstone GC (`tombstone_grace_ms`: 24h), SQLite `blobs` refcount GC, queue retention sweep, hot/cold `journal` archive tiering (`journal_<from>_<to>.sqlite.zst`, blocking deletion until `mirror` upload confirms when `mirror` is active), rolling DB snapshot retention (last 10 or 30d), and `Cell` retirement (`status = 'retired'`, preserves `journal` provenance, reversible via prior `bundle_sha256`). (`Surface` uses `read_epoch` equality for `O(1)` unchanged `=:<CAS>` fast-paths and invalidates `<state>/private/surface_sync.db` baselines solely on `active_bundle_sha` / `schema_hash` change.)

### 2.4 Privacy

**Three named guards, one owner (`assert_no_vault_leak` + `redact_secrets` + `synthesize_pii`):**
- **`assert_no_vault_leak()`** — Resolved Engine Vault literals in raw and encoded forms (hex, base64/base64url incl. offset forms, URL/form encoding, HTML entities, UTF-16LE forms); `Permit` revocation on high-confidence matches only. Applied at `journal` insert, `Io` response ingress, and worker `stdout` boundary. On CLI/worker leak: revoke active `Permit`, zeroize buffers, panic `exit 5` (`E_SECRET_LEAK`). On upstream `Io` response echo inside `up`: drop/quarantine the poisoned response, revoke only the offending `Permit`, increment leak metrics, and post sanitized `{ ok: false, error_code: 'E_SECRET_LEAK' }` to `reply_to` without crashing the daemon.
- **`redact_secrets()`** — Schema `@secret` fields + key patterns (`*token*`, `*secret*`, `*password*`, `*_api_key`, `*_secret_key`, `*_private_key`, `authorization`, `cookie`, `set-cookie`) masked to `"[REDACTED]"` strictly at observability sinks (`journal` insert, HTTP trace logs, and `π_render` output—never mutating live `Io` reply payloads delivered to `Cell`s); `@secret` fields in Surface `@dyffr/codec` hash via Daemon `dyffr_hmac.key` (derived deterministically from `CAPCLI_MASTER_KEY` when set, else host-generated) in `π_sync` and mask in `π_render`. `@secret` fields inside `cells.json_state` remain protected at rest in `0700` `capcli.db` (masked on `journal`/`View`/`π_render`), distinct from `VaultRef`s which resolve from host store or declarative env/secret mounts and never enter `capcli.db`.
- **`synthesize_pii()`** — Deterministic anonymization on JSON fields tagged `@pii`. Applied at `init scaffold --from-corr`, `--to-fixture`, `sim` seed, and *(v2)* `data export --scrubbed` / `data purge`.

### 2.5 Dispatch & Execution Physics

**Admission vs Pre-Turn Gate:** Both gates execute exclusively on the active writer (`up`), never on read replicas. Sync `emit` validates `Permit`, message schema, `--scope-key` narrowing, active-signal + `idx_signals_dedup` idempotency (returning no-op `exit 0, state_modified: false` on hit without double-debiting), `precondition.expected_epoch` (fail-fast `E_STALE_FENCE`), `precondition.view_fence` window/visibility, `corr_id` `turn_budget_ceiling`, queue depth, and disk margin before inserting into `signals` (`exit 1` + `denied` journal row on failure). Dispatcher re-verifies `Permit` / `root_id`, `turn_budget_ceiling`, and `precondition` atomically at Pre-Turn Gate before executing the turn; `permit revoke` flushes `WalMirror` (`head.json` `If-Match`) before acknowledging when `mirror` is active.

1. Atomically claim highest-priority ready `Signal` (`CONTROL > OPS > WORK`, `deliver_at <= dispatch_now`, with anti-starvation aging). Verify `Permit` (`revoked_at IS NULL`, `paused_until IS NULL OR <= dispatch_now`, `turn_budget > 0`, `expires_at > dispatch_now`, `scope_key` match, `taint` check, inbound `message.require_right` check → `E_PERMISSION_DENIED` on miss) and optional `expected_epoch`/`view_fence` CAS. Pre-debit 1 budget unit.
2. Hydrate `cells` JSON + execute cell-level and message-level `prefetch[]` `View`s (enforce `max_prefetch_bytes`). Set `ctx.ts = max(host_now, cell.last_ts)`.
3. Spawn pure pre-bundled Bun subprocess (`BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, `stdin → stdout`, `stderr` logs), `SIGKILL` on `timeout_ms`, enforce `max_call_egress_bytes` (5 MB).
4. Validate output schemas (Engine zero-codegen JSON Schema validator), declared `transitions` (`(pre_state?.status ?? 'null') -> next_state.status` on `Mutate`), & rights (`E_CONTRACT_VIOLATION` / `cell_fault` rollback on miss) → single `BEGIN IMMEDIATE` commits `Mutate`/`Send`/`Cancel`/`Io`/`Fail` + `journal` row.

**Concurrency, Workers & Crash Recovery:** Partition lock set (≤ 1 leased turn per `(cell_type, scope_key, partition_key)`). `max(1, max_workers - 1)` for `WORK`, 1 reserved for `CONTROL`/`OPS` (default 8, min 2). **Cold pre-bundled `.js` Bun process per turn. Zero warm pools. Zero runtime TypeScript transpilation or schema JIT compilation in workers.** `5%` free-disk margin rejects `WORK` (`exit 1: E_DISK_MARGIN`) before starving `CONTROL`/`OPS`. Graceful `SIGTERM` drains active turns and releases `leased` rows immediately. On crash (`SIGKILL` recovery), sweeper reclaims `signals` with `leased_until < now` (`queued` if `attempts < max_attempts`, else `dlq`/`quarantined`) and `io_outbox` `in_flight` rows past `lease_ttl_ms` (`pending` if `idempotent`, `ambiguous` if `at_most_once`).

### 2.6 Failure, Settlement & Fault Attribution

| Terminal Signal Settlement | Trigger |
|---|---|
| `committed` | Effects committed atomically |
| `cancelled` | `Cancel` effect, `cancel_signal`, or shutdown cancel |
| `cancelled_revoked` | `Permit.revoked_at` set before dispatch |
| `expired` | `migrate` invalidated stale precondition or TTL expired |
| `dlq` | `Fail(terminal_reason)` (always terminal), or retries exhausted |
| `ambiguous` | `at_most_once` `Io` HTTP call expired or failed post-egress with unknown remote state (freezes active saga timer until reconciled via `data reconcile-io`) |

**Fault Attribution & Quarantine:**
- `engine_fault` → transient `SQLITE_BUSY` retries with bounded jittered backoff; structural corruption (`E_SCHEMA_DRIFT`, unrecoverable store I/O error) sets `diagnostic.culprit = engine` and pauses worker dispatch.
- `cell_fault` (handler crash/invalid output/retries exhausted) → sets `cells.status = 'quarantined'` (`diagnostic.culprit = cell`), preserves queued mailbox without dropping to DLQ.
- **Thrash Circuit-Breaker (Surface edge calling Governance):** `5` denials on `(permit_id, ...)` through `TransportApp` (`dyffr.wire.ts`) deducts penalty budget and sets `permits.paused_until` (`exit 1: E_THRASH_COOLDOWN`).
- `E_PERMIT_REVOKED` settles queued/pre-turn signals as `cancelled_revoked` (never quarantined); `E_STALE_FENCE` / `E_CAS_DRIFT` settle as `expired` (never quarantined).

### 2.7 Migrate & OCC

- `migrate(vN → vN+1)` bumps `schema_ver`. Pure `upcastState` and `upcastSignal` upgrade stored `cells` and queued `Signal`s atomically during `apply`. Pending approval `Signal`s with stale `expected_epoch` or `view_fence` settle as `expired` (`E_CAS_DRIFT`).
- **Forward-only recovery:** Rollback = re-apply prior `bundle_sha256` or `data restore <snap_id>`.
- **OCC Fence (`expected_epoch` + `view_fence`):** OCC boundaries split cleanly: Engine `view_fence` governs internal `Cell` `ctx.send(..., { precondition: { view_fence } })` (`views.<k>.fence()`) only; `--expected-epoch <N>` enforces per-cell `cells.state_epoch` CAS in `admitSignal`; CLI/MCP `--if-state` / `_sync.if_state` validates scoped View fences natively via `@dyffr/viewsig` in Surface (passing `O(1)` when `tok.cas === write_seq` and `assertVisible` holds; when `write_seq` advanced, re-evaluating the scoped `View` so unrelated writes pass when semantic digest + visibility are unchanged, or failing `exit 4` with a rendered `@dyffr` divergence delta + fresh token). `view_fence` (v1) carries `{ view_id, params, expected_result_sha256 }` and enforces `expected_epoch` at Admission Gate (`E_STALE_FENCE`, with `params.scope_key` containment checked `E_SCOPE_DENIED`) and `expected_result_sha256` against $\pi_{\text{sync}}$ at Pre-Turn Gate (composite `-- @priority` window bounds and `s.ref` payload-walking on internal `view_fence` deferred to v2). Never mutates stale facts.
- `apply` checks `base_bundle_sha` CAS (`v1` = CAS only; `v2` adds `edit_locks`).

### 2.8 Engine `Io` Driver (Declarative HTTP(S) Egress & Webhook Ingress)

*(Shipped in `v1`—no separate JS/TS bridge runtime. `Cell`s shape payloads purely; Engine `Io` executes HTTP(S).)*

- **`resources/<id>.ts`:** Typed `resource(id)` builder chaining `.http({ baseUrlRef, auth, rateLimit })` (using symbolic `EndpointRef` `endpoint://<name>` resolved per deployment by `instance.json` `endpoints` config, deriving `vault_refs[]` from `auth.vaultRef` and `webhook.vaultRef`; `auth`: `bearer | basic | hmac`; `rateLimit`: `callsPerMin`, `callsPerMonth`—zero currency units), `.openapiLock({ specSha256, ops })`, `.operations({ <op>: { method, path, delivery, idempotencyHeader?, req, res, simMock? } })` (`path` template with `:param` substitution, `delivery: idempotent | at_most_once`, optional wire header stamped from `io_outbox.idempotency_key`, pinned OpenAPI 3.0/3.1 JSON `req`/`res` schemas, inline fallback mock stub), and optional `.webhook({ signatureHeader, scheme, vaultRef, toleranceSeconds, target, scopeKey | scopeKeyFrom, partitionKeyFrom?, payloadMap? })` (`hmac_sha256 | stripe_v1 | rfc_standard | ed25519`, `vaultRef: string | string[]` for zero-downtime key rotation, pure JSONPath extraction into the target closed message schema). Active `sim` mode (`mock | sandbox | dry-run | prod-only`), `endpoints` bindings (`{ baseUrl, egressHosts, allowHttp? }`), and webhook `Permit`s (`taint: untrusted` via `permit grant --webhook <resource_id>`) live exclusively in the `Instance` (`instance.json` / `capcli.db`)—keeping mutable DB IDs, environment URLs, and modes out of `bundle_sha256`.
- **Request & Wire-Edge Security:** `Cell`s emit `ctx.io(resource_id, op, req_payload, reply_to)` validated against `operations.<op>.req`; Engine `Io` driver resolves `baseUrlRef` to instance-bound `{ baseUrl, egressHosts }`, binds `:param` URL segments, query/JSON body fields, and optional `idempotencyHeader` from `req_payload` / `io_outbox.idempotency_key`, joining relative `path` strictly to `baseUrl` (host overrides rejected unless in `egressHosts[]`). Execution follows: `1. Call quota & turn_budget + reply-reservation check → 2. Rate bucket + SSRF/payload check → 3. Engine Vault secret attach → 4. IP-pinned transport + budget debit → 5. Reconcile headers & assert_no_vault_leak`. Transport: DNS validated once per hop, connection pinned to the validated IP (TLS name stays the hostname), proxy env ignored, `https`→`http` downgrade refused, cross-origin body/auth redirect refused, S3 on the same transport; endpoints `https`-or-loopback, non-loopback `http` only via per-endpoint `allowHttp: true` opt-in.
- **Idempotency, Replies & `429`:** Every `Io` completion posts the canonical closed reply `{ ok: boolean, data?: <op.res>, error_code?: string, http_status?: number, io_id?: string }` to `reply_to` so `Cell` handlers receive successes and upstream/network failures under one `additionalProperties: false` schema. `io_outbox.idempotency_key` derives deterministically via `HMAC(permit_id, signal_id, op_seq)` (matching `ctx.uuid()`), preventing duplicate upstream calls if a replicated `Signal` replays across an async RPO boundary. `at_most_once` operations persist `io_outbox.idempotency_key` in `capcli.db` (and flush `WalMirror` `head.json` `If-Match` when `mirror` is active) *before* dispatch; failed/timed-out `at_most_once` calls settle `ambiguous` (never auto-retried), freeze active `cancel_key` saga timers on the target instance, and post `{ ok: false, error_code: 'E_IO_AMBIGUOUS', io_id }` until resolved by `capcli data reconcile-io`. `idempotent` failures retry up to `max_attempts`, then emit `{ ok: false, error_code, http_status? }` to `reply_to` (or mark `io_outbox.status = 'failed'`). `429 Retry-After` updates `deliver_at = now + retry_after` without burning `attempts`.
- **Webhook & Telemetry HTTP Edge (`up`):** The sole webhook route is `POST /webhooks/<resource_id>` (plural); every other path, including singular `/webhook/<resource_id>`, returns `404`, and a malformed resource segment returns `400`. Rejects untrusted `scopeKeyFrom` values resolving to `'*'` or empty (`400`); requires `content-type: application/json` (or `+json`; otherwise `415`); returns standard HTTP responses (`202` accepted and admitted as an `untrusted` `Signal` with `{ signal_id, deduplicated }`, `400` malformed body/scope/unknown resource, `401` invalid signature or timestamp outside the symmetric inclusive `|now - t| <= toleranceSeconds` replay window, `404` unknown route, `413` over `max_webhook_payload_bytes`, `415` non-JSON content type, `429` queue full)—never CLI JSON envelopes. Redelivery of the same event (`webhook-id` header, else top-level body `id`, else the identical signed payload) deduplicates on `idx_signals_dedup` and returns `202` with the original `signal_id` and `deduplicated: true` without a second `Signal`; `hmac_sha256` carries no timestamp, so its replay window is the dedup key alone. `stripe_v1` verification is `stripe-signature: t=<unix_seconds>,v1=<hex HMAC_SHA256(secret, "<t>.<raw_body>")>` against each configured `vaultRef` secret (rotation list); escrow maps `$.created` → `webhook_ts`, `$.data.object.id` → `psp_intent_id`, `$.data.object.amount_received` → `captured_cents`, `$.data.object.metadata.{scope_key,order_id}` → scope/partition. Handlers returning `[]` on duplicate/out-of-order webhooks settle idempotently without tripping DLQ/quarantine. Scenario `injectWebhook(resourceId, body)` sits below the HTTP layer: no signature, timestamp-window, or content-type check (the body is an already-parsed object), but field extraction (`scopeKeyFrom`/`partitionKeyFrom`/`payloadMap`) and dedup-key derivation (top-level body `id`, else canonical-body hash) run the same core as HTTP ingress, so a duplicate scenario injection deduplicates on `idx_signals_dedup` exactly like a redelivery. `up` exposes read-only `/metrics` Prometheus counters (`quarantined_cells`, `dlq_depth`, `ambiguous_io`, `wal_bytes`, `free_disk_pct`, `secret_leaks`) and a heartbeat timestamp in `runtime_meta`.
- **Explore Mode:** `capcli emit io.<resource_id>.<op> <json> --corr <id>` executes direct `Io` calls in `sim`/`dev` and logs to `journal` (`prod` mutations gated by `Permit` / `pending_applies`).

### 2.9 Snapshots, Backup & Restore

- **`backup <dir>` / Pre-Apply Snapshot:** Every `apply` takes an automatic non-destructive `VACUUM INTO <state>/private/snapshots/snap_apply_<ts>_<sha>.db` (atomic DB + SQLite `blobs`, never truncating live WAL). `data restore <snap_id>` requires `up` stopped (`down`), replaces `capcli.db` atomically, and—when `mirror` is active—uploads the restored base snapshot while bumping `mirror_epoch` + `mirror_gen` in `head.json` (`If-Match`).
- **`data export --scrubbed` & `import` *(v2)*:** `VACUUM INTO` + `synthesize_pii()` + stripped `permits` + `snapshot.manifest.json` (`instance_id`, `snapshot_sha256`, `bundle_sha256`, `clock_watermark`). `import` checks `instance_id` (`E_IDENTITY_MISMATCH`), `snapshot_sha256`, and `clock_watermark <= host_now + skew_max` (`exit 1`).

---

## 3. Canonical Repository Layout & Workspaces

### `capcli` Runtime Workspace (Non-Monolithic Package Split)

```text
capcli/
└── packages/
    ├── protocol/                    # 0 deps: single static root contract package (wire, schema, cell, resource, scenario, system, engine, governance, SSOT constants & flags)
    ├── contracts/                   # 0 deps: minimal 5-interface Eden surface (CellMessages, CellStates, TopicMessages, IoOperations, Views) shadowed by contracts.d.ts
    ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
    ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
    ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
    ├── surface/                     # External @dyffr/{codec,contracts,merkle,viewsig} TransportApp, surface_sync.db, default SQL views, formatters, SKILL.md
    └── cli/                         # External @dyffr/{contracts,codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, RpcTransport (unix/ssh/https), SKILL.md (→ single binary)
```

### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)

`init` writes `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), `system.manifest` (portable `System` constraints), `<state>/private/instance.json` (synced into `runtime_meta.instance_config_json`), `tsconfig.json` (resolving `@capcli/protocol`, `@capcli/sdk`, and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `<state>/public/`), `SKILL.md`, and `<state>/` (`CAPCLI_STATE_DIR`, `.gitignore`d); domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
When `CAPCLI_STATE_DIR` relocates `<state>` outside the repo, `up` and `init` keep lightweight `protocol/` + `sdk/` + `contracts.d.ts` files synced in `./.capcli/worktree/` so IDE typechecking works with zero manual setup.

```text
workspace/
├── .capcli-root                     # instance_id UUID + optional mirror URI (none|s3://...) + endpoint URI / env profile mapping
├── system.manifest                  # Portable System spec: capcli_version pin, scale caps, blob MIME/size rules
├── tsconfig.json                    # GENERATED strict TS config (exactOptionalPropertyTypes: true) resolving @capcli/sdk & @capcli/contracts
├── SKILL.md                         # GENERATED by Surface CLI (`verify` checks drift; `--no-surface` skips)
├── lib/                             # [lazy] Pure stateless helpers (AST purity + LOC ceiling enforced)
├── cells/                           # [lazy]
│   ├── <cell_id>.ts                 # Single-file TypeScript Cell (fluent cell() chain)
│   └── <cell_id>/                   # Or flat Directory Cell (NEVER nested sub-cells)
│       ├── index.ts                 # cell().build() entrypoint exporting { manifest, handle, fixtures }
│       ├── src/                     # Split pure handlers + schemas (@pii/@secret tags)
│       └── fixtures/                # Unit + regression traces (golden: true markers)
├── resources/<resource_id>.ts       # [lazy] Typed resource() Io spec + pinned OpenAPI lock + optional inline fallback sim mocks
├── views/                           # [lazy overrides; defaults shipped by Surface/CLI]
│   ├── subsequences.sql             # Default override (8 defaults ship in Surface: subsequences, inbox, dlq, quarantined, ambiguous, pending_applies, cell_state, turns)
│   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
├── scenarios/*.ts                   # [lazy] Typed deterministic E2E tests (advanceClock, mockIo, faults)
└── .capcli/                         # DAEMON-OWNED (relocatable via CAPCLI_STATE_DIR)
    ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, surface_sync.db, keys/, snapshots/
    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), protocol/, sdk/ (+ contracts.d.ts), capcli.sock
```

**`--slice <cell_id>` Working Slice (Surface/Tooling):** Exposes target `Cell` + scoped `lib/<cell>_*.ts` RW (shared `lib/` files remain RO unless unsliced) while peer `Cell`s remain RO via generated `contracts.d.ts` stubs from `registry.json`; `verify --slice <cell_id>` rejects cross-cell edits outside the slice.

---

## 4. Unified Control Surface (`CLI` & `MCP` via `@dyffr`)

### 4.1 TransportApp & Rendering

`packages/surface` implements `@dyffr/contracts` `TransportApp` (`{ name: "capcli", version: 1, capabilities: { baseline: true, merkle: true, wal: false, gate: false }, commands, invoke }`); `packages/cli` hosts `serveCli` (driving `@dyffr/cli`) and `serveMcp` (driving `@dyffr/mcp` over stdio or Streamable HTTP). `serveMcp` registers **8 tools** matching the verb surface 1:1 — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb (`--caps`, `--attention`, `--drift`, `--turns`, `--for`, `--fixture`, `--dry-run`, `--session`, `_sync` etc.) via `arguments` on the MCP call. `init`, `up`, `down` remain CLI-only (workspace bootstrap and daemon lifecycle are not agent-invocable). Every CLI verb response has an MCP parity response; the token cage (§4.3) and `TransportErrorPayload` shape are identical over MCP. `CliEnvelope`, `Affordance`, `formatJsonEnvelope`, and `mapOutcomeExit` are deleted — `@dyffr/contracts` owns the wire envelopes, and `exit_code` / `state_modified` are derived from the execution outcome, never stored independently.

- **Universal Options → `ServeCliOptions`:** Universal Capcli options (`--permit`, `--scope-key`, `--intent`, `--corr`, `--env`, `--dry-run`, `--confirm`) map to `ServeCliOptions.{authHeader, headers, isTty}` in pre-dispatch; `--format <compact|json|human>` is the canonical output flag, parsed in `protocol`/`cli` shell before RPC dispatch (zero `--json` alias).
- **Rendering Split:** TTY renders `@dyffr/cli` `renderHumanTable` ($\pi_{\text{render}}$); headless pipes and agents render `@dyffr` compact frames ($\pi_{\text{sync}}$); `--format json` emits `FrameJsonEnvelope` / tool JSON and, on error, exactly one JSON error object on `stdout` with `stderr` empty; human/compact errors emit the `!err` line on `stdout` plus the `TransportErrorPayload` JSON on `stderr`; MCP emits `McpToolCallMeta { outcome: "ok" | "error", retryable, trace_id }`. Sync commands (`query`, View/`--turns` `inspect`, `status --caps|--attention`) run through `@dyffr/codec`; `emit` uses `--if-state` for `@dyffr/viewsig` fencing; control verbs (`init`, bare `status`, `status --drift|--receipt|--watch`, `verify`, `apply`, `permit`, `data`, `up`/`down`, static `inspect`) run as non-sync passthrough commands formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes).
- **Wire Encoding Ownership:** External sync frames, CAS digests, and the `@Scope/State:CAS~ViewSig` token grammar are owned exclusively by `@dyffr/codec` (CBOR + BLAKE3) and `@dyffr/viewsig` (own wire encoding); `Engine` retains JCS `result_sha256` strictly for internal `Cell` `view_fence`. Baselines are computed daemon-side via `<state>/private/keys/dyffr_hmac.key` (`0600`) and `<state>/private/surface_sync.db` (`0700` `private/`), skipped in `O(1)` when `read_epoch === since.cas`, diffed across `write_seq` mutations, and invalidated strictly on `active_bundle_sha` / `schema_hash` change.
- **Remedies:** Failures carry `diagnostic.remedy` + `diagnostic.next_command` in the error payload (`stdout` JSON under `--format json`; `stderr` JSON plus `stdout` `!err` otherwise); responses never embed bearer tokens or `permit_id` values in `--permit` arguments.
- **Output Mode Routing & PTY Guard:** All verbs accept `--format <compact|json|human>`. Whenever `Permit.principal === 'agent'`, `CI`, `NO_COLOR`, or harness markers (`CLAUDE_CODE_*`, `CODEX_*`, `CURSOR_AGENT`) are set—even inside a PTY—output defaults to `compact` with zero ANSI and zero interactive prompts (`--watch` / interactive TTY pickers reject `exit 1: E_CONTRACT_VIOLATION` or `exit 6: E_NEEDS_INPUT`). Non-agent TTY defaults to `@dyffr/cli`'s `human` ANSI table; non-sync control verbs emit ANSI-stripped text when piped or under agent guards.
- **Self-Steering `stdout` & MCP `content` Parity:** Every non-JSON `stdout` and `@dyffr/mcp` `content[0].text` response stays self-sufficient inside the token cage: failures append `! err=<CODE> [path="<f:l:c>"] remedy="<fix + next_cmd>"` on `stdout` (including after `@dyffr` OCC divergence frames), and `exit 0` responses (except `=:<CAS>` no-change polls) append one `≤ 20`-token `> next: <contextual command/syntax>` footer.
- **Sync Fence (`--if-state` / `_sync.if_state`):** Validated natively by `@dyffr/viewsig` plus scoped `View` re-evaluation in Surface; conflicts render `@dyffr` divergence deltas + fresh token ahead of `! err=...` with `exit 4`.
- **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.

### 4.2 Exit Codes, Domains & Flags (Closed)

| Exit | Meaning | `state_modified` |
|---|---|---|
| `0` | OK — committed / read succeeded | `true` or `false` |
| `1` | Denied / verify / static / runtime error (`E_*` `code` in the error payload) | `false` |
| `4` | OCC / ViewSig conflict with divergence frame (`E_STALE_FENCE`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_SCOPE_DENIED`, `E_CAS_DRIFT`) | `false` |
| `5` | Timeout / secret leak (`E_SECRET_LEAK`, `E_WORKER_TIMEOUT`) | `false` |
| `6` | Parked approval / missing secret / ambiguous / parked wait (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`, `E_NEEDS_INPUT`, `E_IO_AMBIGUOUS`, `E_WAIT_PARKED`) | `false` |

**Diagnostic Domains & Codes (Closed):**
- `policy.*` (`E_PERMIT_INVALID`, `E_PERMIT_REVOKED`, `E_BUDGET_EXHAUSTED`, `E_SCOPE_DENIED`, `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_CONTRACT_VIOLATION`, `E_THRASH_COOLDOWN`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_STALE_FENCE`)
(42 closed diagnostic codes total.)
- `verify.*` (`E_VERIFY_COMPILE`, `E_VERIFY_AST`, `E_VERIFY_DETERMINISM`, `E_VERIFY_VIEW`, `E_VERIFY_SCENARIO`, `E_VERIFY_RESOURCE`, `E_VERIFY_SCOPE`)
- `store.*` (`E_TXN_TIMEOUT`, `E_DISK_MARGIN`, `E_PREFETCH_OVERFLOW`, `E_QUEUE_FULL`, `E_SCHEMA_DRIFT`, `E_MIRROR_FENCED`, `E_MIRROR_IO`, `E_IDENTITY_MISMATCH`)
- `worker.*` (`E_WORKER_CRASH`, `E_WORKER_TIMEOUT`, `E_EGRESS_OVERFLOW`, `E_SECRET_LEAK`)
- `io.*` (`E_IO_UPSTREAM`, `E_IO_SSRF`, `E_IO_RATE_LIMIT`, `E_IO_AMBIGUOUS`, `E_MISSING_SECRET`)
- `surface.*` (`E_BANNED_FLAG`, `E_NEEDS_INPUT`), `apply.*` (`E_CAS_DRIFT`, `E_ENV_MISMATCH`, `E_APPROVAL_REQUIRED`, `E_WAIT_PARKED`; *v2:* `E_LOCK_CONFLICT`)

**Banned at parser:** `--force`, `--override-budget`, `--force-prod`, `--verbose` → exit 1 (`E_BANNED_FLAG`).

**CLI Surface:** `--version` prints the version and exits `0`. An unknown verb or unknown flag exits `1` with `E_CONTRACT_VIOLATION`. Missing required arguments exit `6` with `E_NEEDS_INPUT` and usage. `--format json` errors are a single JSON error object on `stdout` with `stderr` empty; human/compact errors are an `!err` line on `stdout` plus the JSON error payload on `stderr`.

**Wait Settlement (`emit --wait`, `permit approve --wait`):** `--wait` follows the admitted `corr_id` until every `Signal` in the correlation settles, parks, or the wait deadline expires. The result `data` always carries `deduplicated`, `wait_status`, and on failure `error_code` + `reason`.

| `wait_status` | Meaning | Exit |
|---|---|---|
| `settled` | All correlation work committed/cancelled | `0` |
| `dead_lettered` | A `Signal` settled to DLQ; a domain `Fail(reason)` surfaces as `E_CONTRACT_VIOLATION` with `reason` in the error | typed by `error_code` (domain `Fail` → `1`) |
| `rejected` | A `Signal` expired or was cancelled by revocation | typed by `error_code` |
| `parked_gate` | Blocked on an approval gate / ambiguous `Io` | `6` (`E_WAIT_PARKED`) |
| `parked_backoff` | Only future-scheduled work remains (approval/saga timer, retry backoff) | `6` (`E_WAIT_PARKED`) |
| `timeout` | Wait deadline expired with work still active | `6` (`E_WAIT_PARKED`) |

**12 Universal Flags (Frozen):**
`--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. `--format <compact|json|human>` is parsed in `protocol`/`cli` shell before RPC dispatch. Per-verb flags (`--slice`, `--recovery`, `--openapi`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.

### 4.3 Token Cage (Composed)

- L1 (`status` / `whoami` snapshot): ≤ 200 tokens (`≤ 800` UTF-8 bytes at `ceil(utf8_bytes / 4)`)
- L2 (`status --caps`): ≤ 150 tokens total (`≤ 600` UTF-8 bytes; `projectCaps` defaults to 5 cells and reports `cells_total` + `has_more`).
- L3 (`inspect`/`query` leaves): ≤ 500 tokens (`≤ 2,000` UTF-8 bytes; `{ items, pagination }`; headless `--budget` defaults to `500` and caps at `500` unless `--out` is passed; `!big` minimum-frame emission applies only while frame size ≤ `500` tokens, failing `exit 6: E_NEEDS_INPUT` to `--out` / `--fields` if a single row exceeds `500` tokens). `--out <file>` writes the full result JSON to the workspace-relative file bypassing the token cage and the JSON envelope cap; stdout and MCP content print only the `out=` receipt (an explicit `--budget` or `--fields` still shapes the file payload). `--fields <a,b>` projects entities to the requested columns plus the key column and scalar fence columns before caps apply; `json`-typed fence columns are included only when explicitly requested.
- Machine JSON output (`--format json`) / `McpToolCallMeta`: ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick` slices first, `--out` writes the full payload to file with receipt-only stdout, `--quiet` suppresses stdout)

### 4.4 Ten Verbs

| Verb | Behavior |
|---|---|
| **`init`** | `[--seed] [--mirror <uri>]` initializes `.capcli-root` (`instance_id`, `mirror`), `system.manifest`, `<state>/private/instance.json`, `tsconfig.json`, `<state>/{private,public}`, `capcli.db`, `root.key`/`agent.key` + initial root `Permit` (`scope_key: '*'`), `SKILL.md`, and `sdk/` (when `--mirror` is set, seeds `base_0.db.zst` + `head.json` via `If-None-Match: *`, refusing `exit 1: E_CAS_DRIFT` if mirror already exists; `--seed` materializes starter `Cell` + `View` + scenario; otherwise workspace folders remain lazy). Also `init --refresh-surface`, `init worktree --slice <cell>` (syncs `sdk/` + `contracts.d.ts` via RPC into `.capcli/worktree/`), `init scaffold <cell\|view\|scenario> \| --from-corr <corr> --to-cell\|--to-scenario\|--to-fixture\|--to-mock`, and `init resource <id> --openapi <url\|file> --ops <list> [--fetch]`. |
| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary `@dyffr`-synced discovery projection over `registry.json` × live state (`L2 <= 150` tokens; accepts `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`) — reporting per-cell `schema_ver`, `summary?`, row count, quarantined/dlq counts, per-cell `can_invoke N/M`, and per-resource `ambiguous` count (`last_error` is v2). `--attention` filters `--caps` to non-healthy entries. `--drift` shows the registry delta vs `active_bundle_sha` (non-sync). `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, `summary?`/doc, concurrency, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight` + **observed** transition counts (`journal.state_diff_json` filtered to `outcome = 'committed'`; `declared \| observed` rendered side-by-side, never stored), per-handle `[covered]` or `[missing: <right>]` against the current permit's `rights[]`, invocable fixture names + `expect_effects`, live row count + status breakdown + quarantined/dlq counts. `<cell> --for <permit_id>` re-renders coverage against a specific permit (authz: own permit always allowed; other permit requires caller `principal === 'human'`, else `E_PERMISSION_DENIED`). `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` and `<permit_id> --turns` route through the unified `turns` default SQL view via `executeWorkspaceView` (`turns` view schema; `--within` grammar `<N>(ms|s|m|h|d)`; default limit 20, `--limit` above 200 rejected; `--outcome` ∈ `committed \| denied \| cell_fault \| engine_fault \| cancelled \| cancelled_revoked \| dlq \| expired \| ambiguous`). `--turns` on `<corr>` or View-backed targets → `E_CONTRACT_VIOLATION`; `--for` on View-backed targets → `E_CONTRACT_VIOLATION`. `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `resource:<id>`, and `view:<id>` are static registry/journal/meta targets (`resource:<id>` also renders live `ambiguous` count; `last_error` and rate buckets are v2). `<cell>:<key>` and `inbox|dlq|quarantined|ambiguous|pending_applies` are `@dyffr` `View`-backed (`cell_state` and built-in default triage SQL views). `@dyffr` View-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) apply strictly to `View`-backed targets and `--turns`, failing closed with `E_CONTRACT_VIOLATION` on static targets. |
| **`query <view> [json]`** | Validates params (`exit 1`; unknown param keys, wrong param types, and reserved `cursor`/`cursor_priority`/`offset`/`after`/`scope_key`/`cut_key` keys are rejected typed, never silently ignored; `params.limit` must be `1..200`, rejected outside, never clamped), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`) and `pagination { has_more, next_cursor }` in the JSON frame (compact frames append `> next_cursor=<cursor>` when `has_more`). `--after <next_cursor>` is the keyset position from a prior page: priority views encode `<priority>:<key>` and reject non-composite cursors typed; numeric-key views reject non-numeric cursors typed. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` cell-row CAS / `--if-state <token>` scoped View fence; `--wait` settles ready/active `corr_id` work per the Wait Settlement table (§4.2) — `settled` exits `0`, `dead_lettered`/`rejected` exit typed by `error_code`, `parked_gate`/`parked_backoff`/`timeout` exit `6` (`E_WAIT_PARKED`), `data` carrying `deduplicated`, `wait_status`, `error_code`, `reason` — and when paired with `--if-state`, emits the updated `@dyffr` view delta + fresh token on `exit 0`; external `topic.<name>` targets are rejected internal-only (`E_CONTRACT_VIOLATION`); `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), **applies the same `upcastState`/`upcastSignal` pipeline as the `verify` `determinism` stage for fixtures declaring `schema_ver < manifest.schema_ver`**, prints `Effect[]` diff and `match`/`drift` against `fixture.expect_effects`, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id` with `CAPCLI_SESSION` env fallback). Accepts `--if-state` + `--format` (rejects `--since`/`--have`/`--repair`/`--fields`/`--budget`/`--after` with `E_CONTRACT_VIOLATION`); supports `io.<resource_id>.<op>` probes in `sim`/`dev`. The client assigns a `corr_id` when `--corr` is absent; a daemon connection lost after a mutating request was sent (including daemon `SIGKILL` mid-emit) exits `6` `E_IO_AMBIGUOUS` `retryable: false` naming the `corr_id` and `capcli inspect <corr_id>` reconciliation step (retry only with the same `--dedup-key`), while a connection refused before send exits `1` `E_IO_UPSTREAM` (request not sent) and a lost read-only request stays `E_IO_UPSTREAM` safe-to-retry. |
| **`verify [<cell>]`** | Single-pass offline truth gate (`--fast`, `--contracts-only`, `--infer-rights`, `--slice <cell>`, `--no-surface`, `--bundle-out <dir>`); client enforces `lstat`/`O_NOFOLLOW` confinement and streams the source archive over `RpcTransport`, with `--bundle-out` streamed back to client disk — see §5. |
| **`apply [<sha\|bundle_dir>]`** | Atomic `Bundle` cutover (`--stage` dry-run against target DB snapshot, `--approve <pending_id>`, `--reject <pending_id>`, auto pre-apply DB snapshot) — see §5. |
| **`permit`** | `list`, `inspect <permit_id>`, `grant` (emits one-time bearer `token`), `revoke <permit_id> --dry-run → --confirm`, `secret set <vault_ref>` (fails `exit 6: E_NEEDS_INPUT` if non-interactive without piped `stdin`; never touches `journal`), `secret reload`, `approve <gate_id> [--note <text>]` (steward one-action approval; resolves target cell, auto-binds `--expected-epoch`, and emits underlying canonical signal). |
| **`data`** | `backup <dir>` (streams snapshot to client disk), `restore <snap_id>`, `blob put <file> [--mime <type>]` / `blob get <sha256> --out <file>` (client-side byte streaming over RPC; blob source must be a regular file inside the workspace — absolute paths outside the workspace, `../`, `.capcli/` sources, symlinks, directories, FIFOs, devices, and sockets reject typed promptly; declared `--mime` is sniffed against content magic bytes / JSON / text shape and mismatches reject `E_CONTRACT_VIOLATION`, including on `--dry-run`, which hashes locally and uploads nothing), `repair <cell[:partition_key]> [--drop-poison]`, `reconcile-io <io_id> --resolution <ok\|fail> [--payload <json>]` (resolves `ambiguous` `Io` rows and resumes sagas), *(v2)* `export --scrubbed`, `import <dir>`, `purge`. |
| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--mirror <uri>] [--webhook-addr <addr>] [--rpc-addr <addr>]` runs dispatcher + `Io` driver + webhook listener (`POST /webhooks/<resource_id>`; ready line reports `{ rpc, webhook }`) + `unix://` (`<state>/public/capcli.sock`) and optional authenticated mTLS/bearer `https://` RPC listener. When `mirror` (`s3://...` in `.capcli-root` / `CAPCLI_MIRROR`) is configured, `up` requires zero manual restore or stop ceremonies: it atomically claims `head.json` via `If-Match` (fencing superseded nodes with `412`), pulls missing `base_<gen>.db.zst` + `wal_<gen>/*` chunks into `<state>/private/capcli.db`, hydrates `<state>/public/bundles/` + `sdk/` caches, runs crash recovery, and starts serving. `down` drains cleanly on `SIGTERM` (flushing final WAL chunks when mirrored); `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. Under `topology_mode: sharded`, stateless `(instance_id, scope_key)` L7 routing proxies distribute tenants across independent `1 Instance = 1 capcli.db = 1 mirror prefix` shards (disabling cross-scope `Send` with `E_SCOPE_DENIED`) while using `read_epoch` (`write_seq`) for read-your-writes replica routing. `up` serves `capcli.db`'s `active_bundle_sha` even if local Git `System` files are ahead (`status --drift` flags `verify && apply` in `> next:` footers). |

### Dry-Run, Projection, and Flag Contracts

**`--dry-run` on `emit`** — runs the handler in a cold pre-bundled subprocess against hydrated pre-state, validates **handler output** (output schemas, declared `transitions`, `executed_rights ⊆ manifest.required_rights`, `expect_effects` when `--fixture`), and returns the `Effect[]` diff. It **skips ingress gates**: permit `rights[]`, `taint`, `expected_epoch` / `view_fence`, queue depth, budget debit. Any ingress gate that *would* fail is reported as `would_deny: [<code>, …]` alongside the effect diff — the agent sees both what the handler *would* do and why the real path would reject it. `--dry-run` is allowed on `quarantined` and `paused` cells (the primary use case is testing a repair). Unknown message on the target cell → `E_NEEDS_INPUT` before spawning. With `--fixture`, `prefetched` comes from the fixture verbatim; without `--fixture`, prefetch executes against live state through the normal path. No budget debit, no journal row, no `state_modified: true`.

**`can_invoke N/M`** — pure projection via `summarizeCoverage(permit, cellRegistryEntry)` in `registry-projection.core.ts`. A message counts as `covered` iff: (a) `require_right` set matches `permit.rights[]` (wildcard `.*` supported), (b) `require_clean: true` requires `permit.taint === 'clean'`, (c) `permit.scope_key === '*'` OR `permit.scope_key === signal.scope_key`. `subscribes` are excluded — topic fan-out is internal, no ingress permit check on subscriber. Same rule drives `status --caps` `can_invoke N/M` and `inspect <cell>` per-handle `[covered]`/`[missing: <right>]`.

**`--for <permit_id>`** — re-renders coverage against a specific permit. Authorization: own permit always allowed; other permit requires caller `principal === 'human'` (steward privilege — cross-permit inspection reveals another principal's affordance set), else `E_PERMISSION_DENIED` (`exit 1`). `<cell> --for <permit_id>` is the only accepted host — `--for` on View targets, `<cell>:<key>`, `inbox`, `dlq`, etc. → `E_CONTRACT_VIOLATION`.

**Flag applicability (fail closed).** View-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) are valid strictly on `query`, `status --caps|--attention`, `inspect --turns`, and `View`-backed `inspect` targets (`<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`); `--if-state` is valid strictly on `emit`. Passing sync flags to static `inspect` targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `resource:<id>`, `view:<id>`) or control verbs (`init`, `up`, `down`, `mcp`, `verify`, `apply`, `permit`, `data`, bare `status`, `emit`) fails with `E_CONTRACT_VIOLATION`. `--turns` on `<corr>` or View targets → `E_CONTRACT_VIOLATION`. `--for` on View targets → `E_CONTRACT_VIOLATION`.

**CLI arg contract (fail closed, help is truth).** `capcli help [<verb>]` / `<verb> --help` is generated from the parser flag registry plus the universal-flag applicability table; help lists exactly the flags accepted for that verb, with sync flags in a conditional section (`status --caps|--attention`, view-backed `inspect`, `inspect --turns`, always on `query`). Unknown verbs/flags/subcommands/positionals, extra positionals, repeated flags, wrong-verb/context flags, and invalid enum/numeric values reject `E_CONTRACT_VIOLATION` (exit 1) with did-you-mean hints and valid sets/ranges (`--format compact|json|human`, `--limit`/`params.limit` 1..200, `--budget` 1..500); `E_BANNED_FLAG` is reserved for `--force`/`--override-budget`/`--force-prod`/`--verbose`. Missing args/values reject `E_NEEDS_INPUT` (exit 6); exit 6 is disambiguated by the error `code` field (`E_NEEDS_INPUT` vs `E_APPROVAL_REQUIRED` vs `E_WAIT_PARKED` vs `E_IO_AMBIGUOUS`). Bool flags accept `--flag`, `--flag=true|false`, `--flag true|false`. `--dry-run`/`--confirm`/`--intent`/`--corr` reject on reads and wherever not honored; `--quiet` suppresses success stdout in every format; `--out` writes the full payload file bypassing stdout token/envelope caps and prints only an `out=` receipt in every format and over MCP, including `status` and `status --caps`. `permit grant` requires `--rights` (grammar + active-registry validated; defaults principal `agent`, grantor taint/scope, turn-budget 100); destructive `data restore|repair|reconcile-io` require `--confirm`, unknown reconcile ids reject typed. Addr grammar is uniform: `--rpc-addr host:port|http://host:port[/path]|unix://<path>|<dir>/<name>.sock`, `--webhook-addr host:port` (port 0 ephemeral), `--mcp-addr host:port[/path]`; invalid addrs and `--mirror` URIs (only `s3://<bucket>[/<prefix>]` or `none`) reject before any state/socket/daemon creation or secret check. `init --dry-run` reports the plan and writes nothing; init/refresh/worktree materialize `.capcli/worktree/contracts.d.ts` (active bundle declarations when applied, starter otherwise). Env: `CAPCLI_STATE_DIR` (same as `--state-dir`, flag wins), `CAPCLI_ENDPOINT`, `CAPCLI_PERMIT`, `CAPCLI_SESSION`, `CAPCLI_MIRROR`, `CAPCLI_MASTER_KEY`.

**`.doc()` and `.summary()`.** `.doc(text)` is required by the SDK `cell()` builder — throws if absent. `.summary(text)` is optional; when present, `≤ 60` chars enforced by SDK at build time (throws) and double-checked by `surface_golden`. `status --caps` renders `summary ?? first_sentence(doc)`. `.doc()` is rendered in full by `inspect <cell>`.

### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)

`SKILL.md` ships as a static ≤ 30-line bootstrap card (the 2 invariants + 10-line `@dyffr` wire legend `@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `!big` + verbatim token rule for `--since`/`--if-state`), because every `stdout` emits its own contextual `> next:` / `! err=` remedy:
1. **Anchor & Blueprint:** Check `status --caps` (map, `can_invoke_now`), drill `inspect <cell>` (handles, transitions, fixtures), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
2. **Verify & Guard:** Follow `stdout` `> next:` / `! err=` remedies (`verify --fast`, `verify`, `apply`, `--if-state <token>`). Halt cleanly on `exit 6` (`E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`).

---

## 5. Verify, OpenAPI Sync & Apply

### 5.1 Verify (Truth Gate)

**Inputs:** Workspace `Bundle` + temporary `VACUUM INTO` DB snapshot. **100% offline, deterministic, never mutates live DB.**

Two cell entrypoints declaring the same cell id fail verify with `E_VERIFY_COMPILE` naming both entrypoint paths; no definition shadows another. `system.manifest` limits parse fail-closed, including `max_webhook_payload_bytes` as an integer in `1..16777216`.

Stages (**9 canonical `VerifyStageName` values**): `ast_purity`, `compile`, `determinism`, `resources` (validates `op.simMock` against `op.res`), `view_proof`, `view_isolation`, `snapshot`, `scenarios` (`await t.drain()` async harness), `surface_golden` (checks `SKILL.md` drift, banned flags, and JSON envelope cage). `prefetch[]` must reference workspace `views/*.sql` (checked in `checkRefReachabilityCore`). (`verify --fast` runs `ast_purity`/`compile` + `view_proof` SQL lexer only.)

**Output:** `.capcli/public/bundles/<bundle_sha256>/` (`registry.json`, pre-bundled `.js` Cell artifacts, bundle-scoped `contracts.d.ts`) + `bundle_sha256` (or exported standalone artifact via `--bundle-out <dir>`).

### 5.2 OpenAPI JSON Sync (`init resource`)

- **Build-time only:** Explicitly fetches OpenAPI 3.0/3.1 JSON on `init resource ... [--fetch]` (never at runtime or `verify`). Rejects Swagger 2.0, XML, `x-*` extensions, and complex `allOf`/`discriminator` polymorphism.
- **Mandatory `--ops` (`≤ 20` ops):** Dereferences selected ops only and pins schemas + `spec_sha256` inside `resources/<id>.ts`.
- **SSRF-validates source URL and `servers[].url`**, generates `resources/<id>.ts` (config + locked schemas + inline sim mock stubs) + `.capcli/public/sdk/contracts.d.ts` `Io` types (consumes zero `lib/` LOC budget).

### 5.3 Apply (Atomic Cutover)

**Gate = `change_class × env` matrix (2-outcome closed: `auto` vs `confirm` via `pending_applies`):**

| change_class | dev | sim | prod |
|---|---|---|---|
| `tightening` | auto | auto | auto |
| `additive_test` | auto | auto | auto |
| `additive_surface` | auto | auto | confirm |
| `retire` *(unpinned)* | auto | confirm | confirm |
| `loosening` *(authority/egress = confirm in all envs)* | confirm | confirm | confirm |
| `golden_edit` *(incl. golden retire)* | auto | confirm | confirm |

Artifacts requiring confirmation stage at most **1 row in `pending_applies` per `Bundle` cutover** (`exit 6: E_APPROVAL_REQUIRED`, returning `op_id: "<pending_id>"` inside the error payload — `stdout` JSON under `--format json`, `stderr` JSON otherwise) enriched with a **Semantic Risk Card** (authority/egress delta, `golden` diff, and exact affected live cell count). `apply <bundle> --stage` executes the `snapshot` stage upcasters dry-run against a live `VACUUM INTO` snapshot of the target DB for remote CI staging. Every cutover takes an automatic `VACUUM INTO <state>/private/snapshots/snap_apply_<ts>_<sha>.db` first. `apply --approve <pending_id>` validates `base_bundle_sha` CAS, enables an atomic ingress admission fence while draining leased turns, runs `reconcileCellIndexes` (using `bundle.registry.limits.max_indexes`) outside the swap txn inside `commitCutoverFullAtomic`, commits upgraded rows + `applied_bundles` + `runtime_meta.active_bundle_sha` atomically inside `< 50 ms` `BEGIN IMMEDIATE`, and expires stale queued signals against the target bundle's `cellSchemaVers`, hydrates `<state>/public/bundles/<sha>/`, verifies `VaultRef` presence, promotes `contracts.d.ts` and syncs `SKILL.md`, and lifts the fence (never silently un-quarantines `quarantined` `Cell`s—`data repair <cell>` owns explicit quarantine recovery). `apply --reject <pending_id>` marks the staged bundle `rejected`.

**Replay:** Under **current policy**, not historical. Result-hash comparison. Live `prod` `Io` ops require `--confirm` under a `human` `Permit`.

---

## 6. Frozen Constants & SLO

| Constant | Value |
|---|---|
| Primitives | **5** (`Cell`, `Signal`, `Effect`, `Permit`, `View`) + `Journal`, frozen. |
| Effects | **5** (`Mutate`, `Send`, `Cancel`, `Io`, `Fail`), frozen. |
| Signal fields | **17**, frozen. |
| Exit codes | **5**, closed (`0, 1, 4, 5, 6`). |
| Universal flags | **12**, frozen. |
| Permit depth | **≤ 1** from root (`root → leaf`). |
| Budget unit | **1** = 1 `Cell` turn or 1 `Io` HTTP call. |
| Pending applies cap | `max_pending_applies`: default **3** per `root_id`. |
| Workers default | **8** (`min 2`, `1` reserved for CONTROL/OPS). |
| Sustained throughput | **100 turns/s**. |
| p99 turn latency | **≤ 2 s**. |
| Execution & Retry bounds | `timeout_ms` default **10,000 ms**; `lease_ttl_ms` default **30,000 ms**; `max_attempts` default **3**; `max_prefetch_bytes` default **1 MB**; `max_call_egress_bytes` **5 MB**. |
| Write-txn lock ceiling | **≤ 50 ms**; WAL checkpoint target **< 100 MB**. |
| DLQ & GC | DLQ: **1,000 items / 30 days / FIFO**; `tombstone_grace_ms`: **24h**; `blobs`: **10 MB** max upload / **300,000 ms** GC grace. |
| Code / Schema ceilings | ≤ 10 msg types/Cell; ≤ 10 cyclomatic complexity/handler; ≤ 65536 bytes compiled worker `.js`/Cell; ≤ 300 LOC/`lib/` file; ≤ 1,500 total `lib/` LOC; ≤ 12 outbound rights; `turn_budget_ceiling` scoped per-`corr_id`; `max_indexes` default **8**/Cell; `max_webhook_payload_bytes` default **1 MB**, valid integer **1..16,777,216** (`FROZEN_LIMITS.MAX_RPC_BYTES`, enforced at manifest parse in `verify`); `max_journal_hot_days` default **30d**. |
| Thrash cutoff | **5** identical denials. |
| Token cage | 200 / 150 / 500 (`ceil(utf8_bytes / 4)`) / 16 KB. |

---

## 7. Delivery Boundary

### Day-1 (`v1` Cohesive Core)
- Single-writer `bun:sqlite` Engine (`<state>/private/capcli.db` `0700` via `CAPCLI_STATE_DIR`, WAL + checkpoint guard, native `WalMirror` `none | s3://...` with `If-Match` fencing + generation WAL, DB-backed `bundles`, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `idx_signals_dedup`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 8 workspace packages (protocol/contracts Node+Bun, rest Bun-only) with fat `capcli` + thin `capcli-remote` bins.
- TypeScript-only cold pre-bundled `.js` Bun worker (`stdin → stdout` JSON, `stderr` logs, `worker.sandbox` confinement (required deny-default OS sandbox + canary probe; cooperative hygiene only), AST purity + double-run determinism, `HMAC` `ctx.uuid`).
- Zero-dep fluent `cell()` (shallow generics) + static `s.*` TS SDK (`s.ref`, `s.ioReply`, `.index`, `.doc`) + strict JCS + `.capcli/public/sdk/contracts.d.ts` cross-cell/view/Io typing + code-derived `registry.json` ontology; single JSON `Cell` storage + partial SQLite expression indexes reconciled at `apply`; `ctx.awaitIo()` / `ctx.awaitSend()` + `deliver_at` + `Cancel` + `expected_epoch`/`view_fence` (`views.<k>.fence()`) CAS + inbound `require_right` gating.
- Unified `Permit` (`human | agent | service`, `rights[]`, `scope_key`, `taint`, `turn_budget`, `paused_until`, `revoked_at`).
- Unified `Io` HTTP(S) driver + typed `resources/*.ts` (OpenAPI lock + inline sim mocks, `journal` replay) + webhook ingress (`taint: untrusted`).
- Unified `View` engine (`{ readonly: true }` `bun:sqlite` pool + single-statement `SELECT`/`WITH` SQL proof + mandatory `:scope_key` bind + `{ items, pagination }`).
- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{contracts,cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--format <compact|json|human>`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--slice` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `init scaffold --from-corr`).

### Deferred to `v2`

- `data export --scrubbed` / `import` / GDPR `purge`.
- `edit_locks` (`v1` = `base_bundle_sha` CAS).
- Scheduled `Cron` triggers (`max_catchup_fires: 1`, `dead_schedule_disable: true`).
- `io_outbox.last_error_at` column and `inspect resource:<id>` live `last_error` rendering (`error_code` and `http_status` already ship on `io_outbox`).
- Composite `-- @priority` keyset bounds and `s.ref` payload walking for internal `view_fence`.
- `on_max_attempts: "pause"|"dlq"`, `wire_bytes_ceiling`, `lifecycle: ephemeral`, and `init resource --infer-from-probe`.
- Live rate-bucket state in `io.wire.ts` surfaced through `inspect resource:<id>` (v1 keeps bucket accounting in memory).

---

## 8. Definitions (Closed, Lint-Enforced)

| Term | Definition |
|---|---|
| `ambiguous` | Terminal settlement for `at_most_once` `Io` requests that expired or failed post-egress with unknown upstream state. |
| `Bundle` | Immutable artifact set (`lib`, `cells`, `resources/*.ts`, `views`, `system.manifest`, plus `verify`-emitted `registry.json`, pre-bundled `.js` workers, and `contracts.d.ts`), persisted in `capcli.db` (`applied_bundles` table) on `apply` and cached in `<state>/public/bundles/<bundle_sha256>/`. |
| `change_class` | Enum: `additive_test \| additive_surface \| tightening \| loosening \| golden_edit \| retire`. |
| `clock_watermark` | `max(ctx.ts)` across `cells` at export *(v2)*. |
| `EndpointRef` | Symbolic `Io` origin identifier (`endpoint://<name>`) bound per deployment in `instance.json` (`{ baseUrl, egressHosts }`), keeping environment URLs out of `bundle_sha256`. |
| `golden fixture` | Fixture marked `golden: true`; `verify` blocks deletion or silent edits without `apply` confirmation. |
| `Instance` | Deployed capability and storage instance (`instance_id` UUID in `runtime_meta` + `.capcli-root`, `.capcli/private/instance.json`, `capcli.db`, `permits`, `root.key`); `import` rejects mismatched `instance_id` (`E_IDENTITY_MISMATCH`, *v2*, exit 1). |
| `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s in `prod` and non-`dev` `io.*`/`apply`; recorded in `journal.audit_meta_json`. |
| `OpenAPI Lock` | Trimmed OpenAPI 3.0/3.1 op subset (`≤ 20` ops) + `spec_sha256` pinned inside `resources/<id>.ts`. |
| `principal` | `Permit` identity class: `human \| agent \| service`. |
| `read_epoch` | Monotonic `runtime_meta.write_seq` captured when a `View` executes; `stale_snapshot` warns if `< current write_seq`. |
| `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
| `session` | Opaque audit label (`≤ 64` chars) stamped into `journal.audit_meta_json.session_id` via `emit --session <id>` or `CAPCLI_SESSION` env; `inspect --session <id>` and `inspect session:<id>` filter/aggregate journal rows by it. Surface never auto-mints a session; harnesses pass their own. |
| `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/` (or exported with `snapshot.manifest.json` and `snapshot_sha256`, *v2*). |
| `summary` | Optional `≤ 60`-char one-line label declared via `.summary(text)` on `cell()`; `status --caps` renders it in place of the first sentence of `.doc()`. Persisted in `registry.json` and checked by `surface_golden`. |
| `System` | Portable application specification (`system.manifest`, `lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) compiled into a `Bundle`. |
| `taint` | Trust provenance on `Permit` (`clean \| untrusted`). `untrusted` blocks `require_clean` targets until sanitized by a `clean` principal. |
| `turn_budget` | Shared credit pool on `root_id` (`1 unit = 1 Cell turn or 1 Io request`). |
| `upcastSignal` | Optional pure function exported by a `Cell` to upgrade queued `Signal` payloads across `schema_ver` migrations during `apply`. |
| `upcastState` | Optional pure function exported by a `Cell` to upgrade persisted `cells.json_state` rows across `schema_ver` migrations during `apply`. |
| `VaultRef` | Symbolic secret identifier (`vault://<name>`) resolved strictly in Engine memory by the `Io` driver; secret bytes never enter `capcli.db` or worker `stdin`. |
| `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256 }` (constructed exclusively by internal `Cell`s via `views.<k>.fence()`; CLI/MCP `--if-state` is validated natively by `@dyffr/viewsig` in Surface) enforcing `expected_epoch` at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate (composite `-- @priority` window bounds and `s.ref` payload-walking deferred to v2). |
| `Working Slice` | Dev-tooling slice (`--slice <cell>`) exposing target `Cell` + `lib/` RW and peer `Cell`s as RO `contracts.d.ts` stubs derived from `registry.json`. |

---

*End of specification.*
