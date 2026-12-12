```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ §0 Layer Dependency @@
 ```text
-Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
+Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
     ↓ calls
 Governance (verify Stages 1-6, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. Headless read-projection framing (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`) sits strictly inside a host-only module in `packages/cli`; `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns SQLite durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
@@ §3 Canonical Repository Layout @@
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
-    └── cli/                         # node:util parseArgs, Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md + host-only @dyffr/{codec,viewsig,merkle} framing (→ single binary)
+    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md (→ single binary)
@@ §4 Unified Control Surface @@
-## 4. Unified Control Surface (`CLI` in `v1`; `MCP` Wrapper in `v2`)
+## 4. Unified Control Surface (`CLI` & `MCP` via `@dyffr`)
 
 ### 4.1 Envelope & Human Rendering
@@ §4.1 Envelope & Human Rendering @@
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
-- **Output Mode Routing (Zero `--format` Flag):** TTY (`isatty && !--json`) renders $\pi_{\text{render}}$ via the 4 `Bun.stringWidth()` archetypes (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; bans `|` table pipes). Headless pipes (`!isatty && !--json`) and *v2* MCP `CallToolResult` emit `compact` $\pi_{\text{sync}}$ wire frames on `query`/`inspect` (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed host-side inside `packages/cli` using `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `Surface`'s `.capcli/private/surface_sync.db` cache (`CAS` = Surface-computed short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated whenever `read_epoch` / `active_bundle_sha` changes); other verbs emit ANSI-stripped plain text from the 4 renderers when piped without `--json`. `--json` always emits the canonical envelope (nesting `{ sync: { token, kind, entities?, ops?, boundary? }, ... }` inside `data`).
-- **Sync Fence Mapping:** Host-side `Surface` requires a full `@Scope/State:CAS[~ViewSig]` token on `--view-fence` (rejects bare delta tokens lacking `@Scope/` with `E_STALE_FENCE`), looks up `(scope_key, current_authz_hash, sync_key)` in `surface_sync.db`, verifies `CAS === cached.view_cas` and `cached.bundle_sha === active_bundle_sha` (failing closed on miss/eviction/principal mismatch with `E_STALE_FENCE`), decodes `f<Fields>` via `registry.json` view column metadata into `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)` matching the exact visible slice (`E_STALE_FENCE` otherwise), constructs `Engine`'s native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and preserves distinct `Engine` failure codes (`E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, `E_STALE_FENCE`).
+- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` with `capabilities: { baseline: true, merkle: true, wal: false, gate: false }` (statically rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound directly to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed operations receiving `@dyffr` `Baseline`/`View`/`Intent` flags and MCP `_sync.*` injection; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only). Host hooks wire `renderHuman` (the 4 `Bun.stringWidth()` archetypes over $\pi_{\text{render}}$, banning `|` table pipes), `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`), and `mapOutcomeExit` (`OK → 0`, `CONFLICT [SCOPE_MISMATCH|FIELD_MASKED|HIDDEN_TARGET|CAS_CONFLICT] → 2`, `ERROR → 2|3|4|5|6`).
+- **Output Mode Routing (`--format` / `--json` / `isatty`):** Sync verbs (`query`, `inspect`, `emit`) accept `@dyffr/cli`'s `--format <compact|json|human>`; universal `--json` forces `--format json` across all 10 verbs. Without `--json`, TTY defaults to `human` ($\pi_{\text{render}}$), while headless CLI pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `.capcli/private/surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP returns `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). Non-sync verbs emit ANSI-stripped plain text when piped without `--json`.
+- **Sync Fence Mapping (`--if-state` / `_sync.if_state`):** Requires a full `@Scope/State:CAS[~ViewSig]` token on `--if-state` (rejects bare delta tokens lacking `@Scope/` with `E_STALE_FENCE`), looks up `(scope_key, current_authz_hash, sync_key)` in `surface_sync.db`, verifies `CAS === cached.view_cas` and `cached.bundle_sha === active_bundle_sha` (failing closed on miss/eviction/principal mismatch with `E_STALE_FENCE`), decodes `f<Fields>` via `registry.json` view column metadata into `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)` matching the exact visible slice (`E_STALE_FENCE` otherwise), constructs `Engine`'s native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and preserves distinct `Engine` failure codes (`E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, `E_STALE_FENCE`).
@@ §4.3 Token Cage @@
 - L3 (`inspect`/`query` leaves): ≤ 500 tokens (`≤ 2,000` UTF-8 bytes; `{ items, pagination }`; headless `--budget` defaults to `500` and caps at `500` unless `--out` is passed; `!big` minimum-frame emission applies only while frame size ≤ `500` tokens, failing `exit 2: E_NEEDS_INPUT` to `--out` / `--fields` if a single row exceeds `500` tokens)
-- Machine JSON envelope (`--json` / *v2* MCP): ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick`/`--out` escape)
+- Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick`/`--out` escape)
@@ §4.4 Ten Verbs @@
-| **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts per-verb read-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`). |
-| **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts per-verb read-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`). |
-| **`emit <target> <json>`** | Enqueues `Signal` (`--intent` required for `agent` mutations; `--dedup-key` for cross-call dedup; `--expected-epoch` / `--view-fence` [JSON fence or full sync token] for CAS + window visibility; `--wait` settles ready/active `corr_id` work where `deliver_at <= now` and `io_outbox` `pending`/`in_flight`, returning once only future timers remain; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`emit <target> <json>`** | Enqueues `Signal` (`--intent` required for `agent` mutations; `--dedup-key` for cross-call dedup; `--expected-epoch` / `--if-state <sync_token>` for CAS + window visibility; `--wait` settles ready/active `corr_id` work where `deliver_at <= now` and `io_outbox` `pending`/`in_flight`, returning once only future timers remain; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--format`) for headless/MCP post-state and divergence framing; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
@@ §4.4 Ten Verbs (up/down) @@
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; *(v2)* `mcp` stdio wrapper. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
@@ §7 Delivery Boundary @@
-- Zero-dep 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
 
-- MCP stdio server wrapper over CLI JSON envelope (CLI `--json` suffices in `v1`).
 - SSH `--env` remote governance.
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ §9 Step D (17c–17e) @@
-# 17c. Cross-cell hidden-target --view-fence (requires full token; resolves buyer_account_id via s.ref('buyer_profile') -> acct_9 > cacct_1) rejected at Admission Gate (0 budget spent, exit 2)
+# 17c. Cross-cell hidden-target --if-state (requires full token; resolves buyer_account_id via s.ref('buyer_profile') -> acct_9 > cacct_1) rejected at Admission Gate (0 budget spent, exit 2)
 capcli emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9",...}' \
   --permit "$AGENT_TOKEN" --scope-key tenant_acme --intent "submit unseen account" \
-  --view-fence @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --json
+  --if-state @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --json
 # -> exit_code: 2, diagnostic.code: "E_FIELD_MASKED" (manual_review missing from @fence-cols f4a8; if present, acct_9 > cacct_1 triggers E_HIDDEN_TARGET)
 
 # 17d. Poll unchanged view after @volatile write on buyer_profile changes Surface view_cas c8d4e1 -> 9a3f02 (2 tokens; unrelated escrow_order writes emit `=`)
 capcli query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_acme \
   --since @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --fields blocked,tier --budget 60 | cat
 # -> =:9a3f02
+
+# 17e. MCP transport (`capcli mcp` via @dyffr/mcp over stdio/HTTP) exposes identical TransportApp with _sync injection & compact frames
+# Request: {"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"@k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1","fields":["blocked","tier"],"budget":60}}}}
+# Result:  {"isError":false,"content":[{"type":"text","text":"=:9a3f02"}],"_meta":{"exit_code":0,"state_modified":false}}
```

No. There were 4 additional critical omissions:

1. **Signal `precondition` field in §1.2**: Did not declare that it is populated directly from Surface `--if-state` / `_sync.if_state`.
2. **Per-verb flags in §4.2 & Agent Protocol in §4.5**: Banned/per-verb flag lists omitted `@dyffr`'s `--format` and `--if-state`, and `SKILL.md` lacked the mutation OCC loop rule.
3. **Definitions in §8**: `view_fence` definition did not specify it is the Engine-internal AST lowering of `--if-state`.
4. **Token Wire Syntax in `demo.md`**: CLI examples passed tokens with a leading `@` (`--if-state @k7m...`, `--since @k7m...`), which violates the wire grammar (the `@` belongs strictly to the Frame Header on `stdout`, never the token parameter).

Here are the complete, non-redundant patches covering all remaining spots:

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ §0 Layer Dependency @@
 ```text
-Surface    (CLI, v2 MCP wrapper, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
+Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
     ↓ calls
 Governance (verify Stages 1-6, apply matrix, pending_applies, snapshots, thrash breaker, export/purge)
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, permits, views, journal, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. Headless read-projection framing (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`) sits strictly inside a host-only module in `packages/cli`; `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and `@dyffr` read-sync state (`.capcli/private/surface_sync.db`) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
@@ §1.2 Signal Fields Table @@
-| `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate |
+| `precondition` | Optional JSON `{ expected_epoch?, view_fence? }` checked atomically at Pre-Turn Gate (constructed by Surface from `--expected-epoch` and `--if-state` / `_sync.if_state`) |
@@ §3 Canonical Repository Layout @@
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
-    └── cli/                         # node:util parseArgs, Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md + host-only @dyffr/{codec,viewsig,merkle} framing (→ single binary)
+    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md (→ single binary)
@@ §4 Unified Control Surface @@
-## 4. Unified Control Surface (`CLI` in `v1`; `MCP` Wrapper in `v2`)
+## 4. Unified Control Surface (`CLI` & `MCP` via `@dyffr`)
 
 ### 4.1 Envelope & Human Rendering
@@ §4.1 Output Routing & View Fence @@
 - **Budget-Exempt:** `status` / `whoami` costs zero `turn_budget`.
-- **Output Mode Routing (Zero `--format` Flag):** TTY (`isatty && !--json`) renders $\pi_{\text{render}}$ via the 4 `Bun.stringWidth()` archetypes (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; bans `|` table pipes). Headless pipes (`!isatty && !--json`) and *v2* MCP `CallToolResult` emit `compact` $\pi_{\text{sync}}$ wire frames on `query`/`inspect` (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed host-side inside `packages/cli` using `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `Surface`'s `.capcli/private/surface_sync.db` cache (`CAS` = Surface-computed short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated whenever `read_epoch` / `active_bundle_sha` changes); other verbs emit ANSI-stripped plain text from the 4 renderers when piped without `--json`. `--json` always emits the canonical envelope (nesting `{ sync: { token, kind, entities?, ops?, boundary? }, ... }` inside `data`).
-- **Sync Fence Mapping:** Host-side `Surface` requires a full `@Scope/State:CAS[~ViewSig]` token on `--view-fence` (rejects bare delta tokens lacking `@Scope/` with `E_STALE_FENCE`), looks up `(scope_key, current_authz_hash, sync_key)` in `surface_sync.db`, verifies `CAS === cached.view_cas` and `cached.bundle_sha === active_bundle_sha` (failing closed on miss/eviction/principal mismatch with `E_STALE_FENCE`), decodes `f<Fields>` via `registry.json` view column metadata into `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)` matching the exact visible slice (`E_STALE_FENCE` otherwise), constructs `Engine`'s native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and preserves distinct `Engine` failure codes (`E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, `E_STALE_FENCE`).
+- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools with `@dyffr` Baseline/View/Intent flags and MCP `_sync.*` schema injection; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough tools (`init`/`up`/`down` CLI-only). Host hooks wire `renderHuman` (the 4 `Bun.stringWidth()` archetypes over $\pi_{\text{render}}$), `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`), and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
+- **Output Mode Routing (`--format` / `--json` / `isatty`):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all 10 verbs. Without `--json`, TTY defaults to `human` ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `.capcli/private/surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP returns `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). On OCC rejection (`E_STALE_FENCE`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`), headless `emit` and MCP emit `@dyffr`'s divergence frame on `stdout` / `content`. Non-sync verbs emit ANSI-stripped text when piped without `--json`.
+- **Sync Fence Mapping (`--if-state` / `_sync.if_state`):** Surface parses `--if-state <Scope>/<State>:<CAS>[~ViewSig]` (rejects bare delta tokens with `E_STALE_FENCE`), verifies cache in `surface_sync.db` (`CAS === cached.view_cas && cached.bundle_sha === active_bundle_sha`), decodes `f<Fields>` to `window.fields`, bounds `params` to `(cursor: after_key, limit: rendered_row_count)`, constructs Engine's native `view_fence` (`{ view_id, params, expected_result_sha256, window }`), and maps rejections to `E_SCOPE_DENIED`, `E_FIELD_MASKED`, `E_HIDDEN_TARGET`, or `E_STALE_FENCE`.
@@ §4.2 Diagnostic Domains & Flags @@
 **Banned at parser:** `--force`, `--override-budget`, `--force-prod`, `--verbose` → exit 3 (`E_BANNED_FLAG`).
 
 **13 Universal Flags (Frozen):**
 `--json`, `--permit`, `--scope-key`, `--intent`, `--corr`, `--pick`, `--out`, `--dry-run`, `--confirm`, `--env`, `--quiet`, `--no-color`, `--help`. Per-verb flags (`--scope`, `--recovery`, `--openapi`, `--format`, `--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--if-state`, `--expected-epoch`, etc.) live strictly on their verbs.
@@ §4.3 Token Cage @@
 - L3 (`inspect`/`query` leaves): ≤ 500 tokens (`≤ 2,000` UTF-8 bytes; `{ items, pagination }`; headless `--budget` defaults to `500` and caps at `500` unless `--out` is passed; `!big` minimum-frame emission applies only while frame size ≤ `500` tokens, failing `exit 2: E_NEEDS_INPUT` to `--out` / `--fields` if a single row exceeds `500` tokens)
-- Machine JSON envelope (`--json` / *v2* MCP): ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick`/`--out` escape)
+- Machine JSON envelope (`--json`) / MCP `_meta`: ≤ 16 KB (`Buffer.byteLength <= 16_384`; `--pick`/`--out` escape)
@@ §4.4 Ten Verbs Table @@
-| **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts per-verb read-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`). |
-| **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts per-verb read-sync flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`). |
-| **`emit <target> <json>`** | Enqueues `Signal` (`--intent` required for `agent` mutations; `--dedup-key` for cross-call dedup; `--expected-epoch` / `--view-fence` [JSON fence or full sync token] for CAS + window visibility; `--wait` settles ready/active `corr_id` work where `deliver_at <= now` and `io_outbox` `pending`/`in_flight`, returning once only future timers remain; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>`, `dlq`, `quarantined`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`query <view> [json]`** | Validates params (`exit 2`), runs `views/*.sql` with `:scope_key` + keyset `LIMIT`, returns provenance (`view_sha256`, `read_epoch`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`emit <target> <json>`** | Enqueues `Signal` (`--intent` required for `agent` mutations; `--dedup-key` for cross-call dedup; `--expected-epoch` / `--if-state <token>` for CAS + window visibility; `--wait` settles ready/active `corr_id` work where `deliver_at <= now` and `io_outbox` `pending`/`in_flight`, returning once only future timers remain; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--format`) for headless/MCP post-state and divergence framing; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
@@ §4.4 Ten Verbs (up/down) @@
-| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; *(v2)* `mcp` stdio wrapper. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
+| **`up` / `down`** | `up [--env <dev\|sim\|prod>] [--webhook-addr <addr>]` runs dispatcher + `Io` driver + webhook listener + `.capcli/public/capcli.sock` RPC listener; `down` drains cleanly on `SIGTERM`; `--recovery` enters RO diagnostics; `mcp` serves `@dyffr/mcp` over stdio or Streamable HTTP against the same `TransportApp`. All agent CLI commands route over `.capcli/public/capcli.sock` when `.capcli/private/` is `0700`. |
@@ §4.5 Autonomous Agent Protocol @@
 5. **Verify & Apply:** Resolve `E_*` diagnostics without deleting `golden: true` fixtures; deploy via `apply`. On `exit 6`, halt and report `pending_id` or `E_MISSING_SECRET`.
+6. **Guarded Mutation Loop:** When mutating with preconditions, pass `--if-state <token>` (from prior `query`/`inspect`) to eliminate concurrent drift; on `exit 2` (`E_STALE_FENCE`, `E_HIDDEN_TARGET`), consume the returned divergence frame to reconcile before retrying.
@@ §7 Delivery Boundary @@
-- Zero-dep 10-verb `capcli` CLI with lazy user workspace materialization (`--json` envelope, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
 
 ### Deferred to `v2`
 
-- MCP stdio server wrapper over CLI JSON envelope (CLI `--json` suffices in `v1`).
 - SSH `--env` remote governance.
@@ §8 Definitions @@
-| `view_fence` | Optimistic precondition `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }` enforcing `key_domain` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
+| `view_fence` | Internal Engine precondition `{ view_id, params, expected_result_sha256, window?: { key_domain?, after_key?, cut_key?, fields? } }` (lowered by Surface from `--if-state` / `_sync.if_state`) enforcing `key_domain` window/field visibility at Admission Gate and semantic $\pi_{\text{sync}}$ `result_sha256` at Pre-Turn Gate. |
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ §9 Step D (17–17e) @@
-# 17. Query scoped SQL view: JSON envelope vs headless compact delta & ViewSig fence
+# 17. Query scoped SQL view: JSON envelope vs headless compact delta & ViewSig token
 capcli query buyer_risk_profile '{"account_id":"*","limit":10}' --scope-key tenant_acme --json
 
 # 17b. Headless pipe emits compact π_sync frame with budget & field projection (2 rows exist: acct_1, acct_2; CAS = Surface view_cas)
 capcli query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_acme --fields blocked,tier --budget 60 | cat
 # -> @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1
 # -> + acct_1 blocked=0 tier="vip"
 # -> ... 1/2 >acct_1
 
-# 17c. Cross-cell hidden-target --view-fence (requires full token; resolves buyer_account_id via s.ref('buyer_profile') -> acct_9 > cacct_1) rejected at Admission Gate (0 budget spent, exit 2)
+# 17c. Cross-cell hidden-target --if-state (requires full token; resolves buyer_account_id via s.ref('buyer_profile') -> acct_9 > cacct_1) rejected at Admission Gate (0 budget spent, exit 2)
 capcli emit escrow_order:ord_999.checkout_submitted '{"order_id":"ord_999","buyer_account_id":"acct_9",...}' \
   --permit "$AGENT_TOKEN" --scope-key tenant_acme --intent "submit unseen account" \
-  --view-fence @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --json
+  --if-state k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --json
 # -> exit_code: 2, diagnostic.code: "E_FIELD_MASKED" (manual_review missing from @fence-cols f4a8; if present, acct_9 > cacct_1 triggers E_HIDDEN_TARGET)
 
 # 17d. Poll unchanged view after @volatile write on buyer_profile changes Surface view_cas c8d4e1 -> 9a3f02 (2 tokens; unrelated escrow_order writes emit `=`)
 capcli query buyer_risk_profile '{"account_id":"*"}' --scope-key tenant_acme \
-  --since @k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --fields blocked,tier --budget 60 | cat
+  --since k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1 --fields blocked,tier --budget 60 | cat
 # -> =:9a3f02
+
+# 17e. MCP transport (`capcli mcp` via @dyffr/mcp over stdio/HTTP) exposes identical TransportApp with _sync injection & compact frames
+# Request: {"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"k7m2p9x1/m3b8x2v9:c8d4e1~f4a8,cacct_1","fields":["blocked","tier"],"budget":60}}}}
+# Result:  {"isError":false,"content":[{"type":"text","text":"=:9a3f02"}],"_meta":{"exit_code":0,"state_modified":false}}
```


Yes. You caught a real leak: **`capcli` is still overriding `@dyffr/cli`'s native `--format human` renderer with its own custom TUI.**

Specifically:
1. **`capcli.architecture.md` (§0, §3, §4.1, §7):** Forces a custom 4-archetype `Bun.stringWidth()` TUI (`renderHuman` hook) across *all* commands—duplicating `@dyffr/cli`'s built-in `--format human` $\pi_{\text{render}}$ table renderer on `query`/`inspect`/`emit`.
2. **`capcli.demo.md` (Step 12):** `capcli inspect corr_ord_900` renders a bespoke 11-line Unicode tree instead of `@dyffr/cli`'s native `--format human` table (TTY) / `compact` frame (piped), while `emit` conflicts (Step 16) omit `@dyffr`'s divergence frame. *(Step 8 `capcli verify` is a compiler/test runner, not an entity view—control-plane stage output there is normal).*

If `@dyffr/cli` owns TTY/pipe/JSON rendering for all sync verbs (`query`, `inspect`, `emit`) natively, and `capcli` keeps `Bun.stringWidth()` strictly for **control-plane & error formatting** (`status`, `verify`, `diagnostic`), apply this incremental patch on top of the previous diff:

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ §0 Layer Dependency @@
-Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, affordances, 4 renderers, @dyffr sync cache, operational views)
+Surface    (CLI + MCP via @dyffr/{cli,mcp}, SKILL.md, affordances, control-plane renderers, @dyffr sync cache, operational views)
@@ §3 Canonical Repository Layout @@
-    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), Bun.stringWidth() 4 renderers, fetch({unix}) RPC, SKILL.md (→ single binary)
+    └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, fetch({unix}) RPC, SKILL.md (→ single binary)
@@ §4.1 Envelope & Human Rendering @@
-- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools with `@dyffr` Baseline/View/Intent flags and MCP `_sync.*` schema injection; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only). Host hooks wire `renderHuman` (the 4 `Bun.stringWidth()` archetypes over $\pi_{\text{render}}$), `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`), and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
-- **Output Mode Routing (`--format` / `--json` / `isatty`):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all 10 verbs. Without `--json`, TTY defaults to `human` ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `.capcli/private/surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP returns `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). On OCC rejection (`E_STALE_FENCE`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`), headless `emit` and MCP emit `@dyffr`'s divergence frame on `stdout` / `content`. Non-sync verbs emit ANSI-stripped text when piped without `--json`.
+- **`@dyffr` `TransportApp` Binding:** `packages/cli` exports `TransportApp` (`capabilities: { baseline: true, merkle: true, wal: false, gate: false }`, rejecting `--op-id`, `--until`, `--timeout`, `--allow-racy-cas`) bound to `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `query`, `inspect`, and `emit` register as sync-framed tools rendered natively by `@dyffr/cli` and `@dyffr/mcp`; control verbs (`init`, `status`, `verify`, `apply`, `permit`, `data`, `up`/`down`) register as non-sync passthrough commands (`init`/`up`/`down` CLI-only) formatted via `Bun.stringWidth()` (`Diagnostic span+caret`, `Unicode tree`, `Aligned receipt`, `Sliced doc`; zero `|` table pipes). Host hooks on `TransportApp` wire `formatJsonEnvelope` (nesting `{ sync: { token, kind, entities?, ops?, precond?, boundary? }, ... }` inside `data`) and `mapOutcomeExit` (`OK → 0`, `CONFLICT → 2`, `ERROR → 2|3|4|5|6`).
+- **Output Mode Routing (`--format` / `--json` / `isatty`):** Sync verbs (`query`, `inspect`, `emit`) accept `--format <compact|json|human>`; universal `--json` forces `--format json` across all 10 verbs. Without `--json`, TTY defaults to `@dyffr/cli`'s built-in `human` ANSI table ($\pi_{\text{render}}$), while headless pipes and `@dyffr/mcp` `CallToolResult.content` emit `compact` $\pi_{\text{sync}}$ frames (`@Scope/State:CAS~ViewSig`, `=`, `=:<CAS>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`) computed via `.capcli/private/keys/dyffr_hmac.key` (`0600`) and `.capcli/private/surface_sync.db` (`CAS` = short JCS SHA-256 over $\pi_{\text{cas}}$, invalidated on `read_epoch` / `active_bundle_sha` change; MCP returns `{ exit_code, state_modified, diagnostic?, affordances? }` in `_meta`). On OCC rejection (`E_STALE_FENCE`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`), headless `emit` and MCP emit `@dyffr`'s divergence frame on `stdout` / `content`. Non-sync control verbs emit ANSI-stripped text when piped without `--json`.
@@ §7 Delivery Boundary @@
-- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, 4 `Bun.stringWidth()` human renderers, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
+- 10-verb `capcli` CLI + MCP (`serveCli` + `serveMcp` via external `@dyffr/{cli,mcp,codec,viewsig,merkle}` `TransportApp`) with lazy user workspace materialization (`--json` / `--format`, `@dyffr/cli` sync rendering + control-plane `Bun.stringWidth()` formatters, `whoami` snapshot, `--scope` slices, `verify`, `pending_applies` `apply`, `SKILL.md` generator, Surface-shipped default `views/`, `data trace --to-cell|--to-scenario`).
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ §9 Step D (12, 16) @@
-# 12. Inspect causal Unicode tree (zero `|` table pipes)
+# 12. Inspect causal trace: TTY uses @dyffr/cli native --format human (π_render); piped uses compact π_sync
 capcli inspect corr_ord_900 --scope-key tenant_acme
 
 ```text
-corr_ord_900  (scope=tenant_acme, turns=6, budget=8)
-  ├─ [1] escrow_order:ord_900.checkout_submitted       committed   epoch=1   18ms
-  │   ├─ [2] ledger:ord_900.reserve                    committed   epoch=1   14ms
-  │   │   └─ [3] escrow_order:ord_900.ledger_reserved  committed   epoch=2   16ms
-  │   │       └─ [io] stripe.create_intent             done        pi_sim_100  22ms
-  │   │           └─ [4] escrow_order:ord_900.stripe_intent_ready  committed  epoch=3  15ms
-  │   │               ├─ [5] topic.escrow_event → notify           committed   8ms
-  │   │               │   └─ [io] slack.post_message             done        ts=1700000000.1  14ms
-  │   │               │       └─ [6] notify.slack_ack          committed   5ms
-  │   │               └─ [queued] escrow_order:ord_900.saga_timeout  deliver_at=+24h
-  └─ status=awaiting_approval  gate_id=a4f9...  expected_epoch=3
+ SEQ  TARGET                               STATUS     EPOCH  DURATION_MS
+ 1    escrow_order:ord_900.checkout_submitted  committed  1      18
+ 2    ledger:ord_900.reserve                   committed  1      14
+ 3    escrow_order:ord_900.ledger_reserved     committed  2      16
+ 4    escrow_order:ord_900.stripe_intent_ready committed  3      15
+ 5    notify.dispatch                          committed  -      8
+ 6    notify.slack_ack                         committed  -      5
+```
+
+```bash
+# Piped headless inspect emits @dyffr compact frame (strips volatile duration_ms)
+capcli inspect corr_ord_900 --scope-key tenant_acme | cat
+# -> @a8f1c3d2/p9q2r4s6:e3
+# -> + 1 target="escrow_order:ord_900.checkout_submitted" status="committed" epoch=1
+# -> ...
 ```
@@ §9 Step D (16) @@
 # 16. Stale retry on epoch=3 after approval bumped epoch to 5 -> rejected safely
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"a4f9","decision":"approve"}' \
-  --expected-epoch 3 --scope-key tenant_acme --json
-# -> exit_code: 2, diagnostic.code: "E_STALE_FENCE"
+  --expected-epoch 3 --scope-key tenant_acme | cat
+# -> @b4c8e1f0:e5
+# -> ~ ord_900 /status: "awaiting_approval"→"captured"
+# -> exit 2 (stderr: {"diagnostic":{"code":"E_STALE_FENCE"}})
```

