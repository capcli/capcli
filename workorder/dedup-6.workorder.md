```markdown
# `workorder.md` — Day-1 Canonical Refactor (`capcli`)

**Status:** Executable parallel-agent work order  
**Baseline (`docs/package-graph.md`):** `61,920 LOC` / `366 src/` files / `12` packages  
**Default Target (Tier 1 — Zero Intended-Feature Regression):** `~43,000–48,000 LOC` (`−22% to −30%`), `~130–160 src/` files, zero doc-vs-code drift, zero layer/type leaks, zero compat shims.  
**Optional Target (Tier 2 — Requires Owner Sign-Off in §8):** `~29,000–35,000 LOC` (`−45% to −55%`).

---

## 0. Non-Negotiable Laws (Every Agent Must Obey)

1. **Zero backward compatibility.** No `V2`/`Legacy`/`Old`/`Compat` names, no deprecated flags/fields, no fallback branches for removed shapes, no migration shims over deleted schemas, no `env_or_host_store`/`icacls`/`CliEnvelope` ghost prose in code or docs.
2. **Zero aliasing.** No `export type X = Y`, no `interface X extends Y {}`, no `export *`, no `ReturnType<...>`/`Parameters<...>`/`Awaited<...>` exports, no `const fn = importedFn` wrappers, no `tx_seq` synonym in docs (use `write_seq` exclusively).
3. **Zero layer or concern leaks.**
   * `packages/protocol`: zero deps, 100% sync-pure, zero OS/Bun/SQL/AWS/UI-formatting/env-reading logic.
   * `packages/runtime`: sole `node:*`/`bun:*` owner (`bun:sqlite` solely in `sqlite.adapter.ts`); zero domain concepts (`MODULE_SOURCE_DIRS`, worktree/workspace semantics, archive domain schemas).
   * `packages/engine`: zero raw `node:*`/`bun:*`, zero `SqliteSession` escaping outside `engine`, zero hand-rolled IPC framing (use `@capcli/wire`), zero `*Pure` crypto where native runtime crypto is imported.
   * `packages/governance`: build/verify/apply only — zero hot-path runtime permit enforcement (`thrash`).
   * `packages/surface`: zero `src/` import of `@capcli/sdk`, zero `renderHelpTextCore` presentation formatting, zero mutable init-cycle ref boxes.
   * `packages/client`: sole owner of argv parsing, terminal error formatting, and help rendering (both CLI `--help` and MCP `help: true`).
   * `packages/cli`: thin multi-call entrypoint only; zero `@dyffr`, zero side-effectful self-execution on library import.
4. **Role purity.** `*.types.ts` = closed types only; `*.core.ts` = pure sync; `*.adapter.ts` = capability leaf (`*.types.ts` local imports only); `*.wire.ts` = IO/orchestration; `index.ts` = explicit named re-exports only. **No gratuitous 1-to-1 `.core`/`.wire` file splits for trivial features** — keep cohesive units together when purity is preserved inside separate pure functions or module boundaries.
5. **Single casing law (honest & enforced).**
   * **All** wire/IPC/DB/registry/manifest/error/SDK-option contracts are `snake_case` everywhere — delete every camelCase↔snake_case translation DTO (`DiagnosticOptions`, `ApplyOptions`, `CellSendOptions`, `CellFixtureTurn`, etc.).
   * Local TS function params/internal vars may remain `camelCase`; docs must state that distinction honestly instead of lying "snake_case everywhere."
6. **Hard bans.** Zero comments (except shebangs & SQL/functional directives); zero `any` (explicit/implicit/`as any`); zero `as` casts (except `as const`); zero `!`; zero floating promises; zero `TODO`/`FIXME`/`HACK`; zero `mock`/`spyOn`/`.skip`/`.todo`/`.only` in tests; zero unapproved `node_modules` deps.
7. **Intended features preserved (Tier 1 MUST NOT regress).**
   * All 5 primitives, 5 effects, 5 exit codes (`0,1,4,5,6`), 12 verbs, 8 MCP tools, 9 `verify` stages, 44 diagnostic codes (fix `Signal` count to 18 fields in docs).
   * `capcli.lock` OS exclusive lock, `bumpMutationSeq` sole sequence law, sealed `EngineStore`, centralized mirror write gate, `outbox.authorize` pre-egress gate, `worker.sandbox: required` OS canary, `isolated` peer confinement (`io` + `sql_view`), Ed25519 bundle signing, `modules[].exports` privacy before wildcards, `assertTopologySupportedCore` rejecting `"sharded"`, `:scope_key` tenant isolation, zero `@secret` `json_extract` SQL exposure, and `@dyffr` / `WalMirror` / `openapi` (unless owner checks §8 `[OPT-CUT]`).
8. **Write-glob discipline.** Agents edit **only** their assigned globs. Never touch `docs/package-graph.md` by hand (regenerated in Wave 3). Never invent a `LICENSE` file or `"license"` field (owner decision — see §8).

---

## 1. Execution DAG & Ownership Matrix

Strict DAG alignment prevents broken intermediate builds and merge conflicts:

```text
Wave 0A:  Agent P  → packages/protocol/**
Wave 0B:  Agent R  → packages/runtime/**          [parallel]
          Agent W  → packages/wire/**             [parallel]
Wave 1A:  Agent S  → packages/sdk/**, packages/ext-sdk/**     [parallel]
          Agent E  → packages/engine/**                       [parallel]
          Agent I  → packages/io-server/**                    [parallel]
          Agent V  → packages/sql-view-server/**              [parallel]
          Agent C  → packages/client/**                       [parallel]
          Agent X  → extensions/capcli-ext-fs/** (if present) [parallel]
Wave 1B:  Agent G  → packages/governance/**
Wave 1C:  Agent U  → packages/surface/**  →  Agent B → packages/cli/**
Wave 2:   Agent D  → docs/**, packages/surface/assets-src/sdk/GUIDE.md  [parallel]
          Agent Q  → scripts/gate/**                                    [parallel]
Wave 3:   Coordinator → full gate, tests, build, package-graph regen, verify:pack, compile determinism
```

No two concurrent agents share any file glob.

---

## 2. Wave 0A — Contract Freeze (`Agent P`: `packages/protocol/**`)

**Goal:** Strip `protocol` from a 12,158-LOC junk drawer into a strict pure contract root.

### Delete / Evict (Zero Compat)
* Evict OS/Bun/SQL/AWS/UI leakage (move into owning Wave 0B/1A packages — do NOT leave re-exports):
  * `SqlScalar`, `reqSqlStr`, `reqSqlNum`, `reqSqlBlob` → `@capcli/runtime` (`sqlite.adapter.ts`).
  * `formatAmzDateCore` → `@capcli/engine` (`s3.core.ts`).
  * `sleepSyncCore`, `retryOnWindowsBusyCore`, `bunExecutableNotFoundError`, `sandboxUnavailableError` → `@capcli/runtime`.
  * `formatErrLine` → `@capcli/client`.
  * `renderHelpTextCore`, `pageHelpTextCore`, `cli-help.core.ts` → `@capcli/client` (keep pure `CLI_COMMAND_SPECS`/`CLI_FLAG_SPECS` data in `protocol`).
  * `session-policy.core.ts` env-key heuristic (`isAgentHarnessVar`, `isAgentHarnessEnv`, `resolveSessionId`) → `@capcli/runtime`/`@capcli/client` (keep `resolveEffectiveTty` pure boolean helper if needed).
* Delete dead `bundle.swap` IPC contract: remove `"bundle.swap"` from `IpcMethod`, `IpcRequestMap`, `IpcResponseMap`, `BundleSwapRequest`, `BundleSwapResponse`, `bundle:swap` from `IpcRight`, and `decodeIpc*` entries.
* Delete `assertBundleSha64` (keep `assertSha256Hex` only — same 64-hex contract).
* Delete redundant `sql-scan.core.ts` code duplicated with `governance` (shrink to minimal `:param` rewrite + `stripSqlLiteralsAndComments` used by `sql-view-server` + `governance`, single source).
* Keep `sha256.core.ts` / `encodeBase64Pure` **only** because `protocol`/`sdk` declare `Node >=18` pure sync zero-dep (forbid `engine`/`io-server` from using `*Pure` in Wave 1A).

### Fix Structural Bugs & Consolidate
* **Kill positional `DIAGNOSTIC_META` mapping** in `diagnostics.core.ts`: replace `domainForIndex(index: number)` / `metaEntry(code, index)` with an explicit `DIAGNOSTIC_META = { E_PERMIT_INVALID: ["policy", 1], ... } satisfies Record<DiagnosticCode, readonly [DiagnosticDomain, ExitCode]>`. Reordering codes must never silently shift domains/exits.
* **Single `VaultMethod` union** exported in `ipc.types.ts` (replaces duplicate `VaultIpcMethod` in `engine` and `VaultMethod` in `io-server`).
* **Export `decodeChangefeedRowEntry` / `decodeChangefeedEntry`** from `ipc-codec.core.ts` so `ext-sdk` and `capcli-ext-fs` stop re-decoding changefeed entries.
* **One unified decoder**: converge `decode.core.ts`, `cell-manifest.core.ts`, `schema-decode.core.ts`, `template.core.ts`, `system-manifest.core.ts`, `view-def.core.ts`, `wire-decode.core.ts`, `transport-codec.core.ts` onto `decodeStruct` (delete redundant hand-rolled duplicate `req*`/`opt*` walkers except primitives used inside `decodeStruct`). Eliminate `assertNoDuplicateJsonKeys` redundant scanner bloat by keeping one tight streaming dupe-key check.
* **One declarative command/flag table** (`cli-flags.core.ts` + `cli-verbs.core.ts` + `command-wire.core.ts` + `transport-commands.core.ts` merged into 2 cohesive files: `cli-spec.core.ts` [specs + validation + MCP JSON schema projection] and `cli.types.ts`). Zero triple validation.
* **Kill camelCase↔snake_case shadow DTOs** (Day-1 canonical `snake_case`):
  * `DiagnosticOptions`: `next_command`, `op_id`, `retry_after_ms`, `trace_id`.
  * `ApplyOptions`: `root_id`, `proposed_by`, `base_bundle_sha`, `approve_pending_id`, `state_dir`, `bundles_dir`, `snapshot_dir`, `worktree_dir`.
  * `CellSendOptions`: `deliver_at`, `reply_to`, `cancel_key`, `dedup_key`, `partition_key`.
  * `CellFixtureTurn`: `schema_ver`, `expect_effects`.
  * `IoOutboxQuotaRecord`: `row`, `permit_id`, `min_count`, `month_count`.
  * `WebhookScopeSelector`: `scope_key` | `scope_key_from` (never `scopeKey`).
  * `VerbResult` / `TransportInvocationResult`: align to `exit_code`, `state_modified`, `next_command`, `client_files`, `render_entities` (matching wire payloads directly).
* **Drop redundant `ModuleFields` self-stamps from input specs** (`CellManifest`, `ExternalViewSpec`, `ViewSpec` — `modules[].exports` is the sole SSOT; keep derived `module`/`visibility` strictly on projected output DTOs like `BundleCellSchema`/`BundleViewSchema` and `RegistryJson` if needed, or compute on read from `registry.modules`).
* **Consolidate `protocol` files** from `64 → ~18–22` cohesive files (e.g., merge tiny single-function files like `turn-id.core.ts`, `auth-header.core.ts`, `suggest.core.ts`, `dot-path.core.ts`, `utf8.core.ts`, `bytes.core.ts` into coherent modules while keeping `src/index.ts` clean).
* **Unify `parseBindAddr` / `normalizeRpcAddrCore` / `parsePort`** in `url.core.ts`.

### Acceptance (`Agent P`)
* `bun run typecheck` passes within `packages/protocol`.
* Zero `SqlScalar`, `formatAmzDateCore`, `sleepSyncCore`, `formatErrLine`, `renderHelpTextCore`, `bundle.swap`, `assertBundleSha64`, or `domainForIndex` anywhere in `packages/protocol`.
* `protocol` `src/` ≤ ~6,500 LOC, ≤ 24 files, zero external deps.

---

## 3. Wave 0B — Runtime & Wire Foundations (Parallel)

### `Agent R`: `packages/runtime/**`
* Absorb evicted OS/SQL/Bun helpers: `SqlScalar`, `reqSqlStr`, `reqSqlNum`, `reqSqlBlob`, `sleepSyncCore`, `retryOnWindowsBusyCore`, `bunExecutableNotFoundError`, `sandboxUnavailableError`.
* **Single HTTP client stack** (`http-client.adapter.ts`): add TLS options (`ca`/`cert`/`key`/`reject_unauthorized`, `redirect`, `signal`) to DNS-pinned `node:http`/`node:https` transport and **delete** the separate `fetch`-based `operatorHttpRequestWithDeps` stack. One transport, one error mapper.
* **Single path-confinement primitive** (`fs.adapter.ts`): consolidate `assertWindowsSafeRelative`, `confinedJoin`, `assertNoSymlinkEscape`, `readConfinedBytes`, `writeConfinedFile`, `writeConfinedClientFile` onto one handle/descriptor-safe path guard (`O_NOFOLLOW` where POSIX supports it; explicit TOCTOU limitation documented once).
* **Strip domain leakage** out of `runtime`: move `MODULE_SOURCE_DIRS`/`isModuleIdCore`/archive-slice domain filtering (`archive.wire.ts`) to `governance`/`client`, keep `runtime` strictly generic archive/walk IO. Move `withSqliteRebuildLock` to `surface/sync-cache.wire.ts` (uses `acquireExclusiveFileLock` from `runtime`).
* **Smart `manifest-anchor.wire.ts`**: bypass runtime SHA-256 re-hashing when `isBunfsPath(dir)` (assets are already baked inside the signed compiled binary); preserve verification for disk/npm trees.
* **Split `sandbox.adapter.ts`** cleanly into worker sandbox vs server sandbox helper functions without duplicating `bwrap`/`sandbox-exec` assembly; remove `sleepSyncMs` from any async caller path (keep strictly for sync `sqlite.adapter.ts` open retry).
* **Isolate `bun:ffi` ABI bindings** into one small internal helper or keep cleanly documented inside `lock.adapter.ts`/`socket.adapter.ts` with explicit arch check and `0600` POSIX-only contract (zero fake Windows ACL claim).

**Acceptance (`Agent R`):** Zero domain symbol imports from `@capcli/protocol` beyond generic IO/error/JCS types; single HTTP client stack; `runtime` passes all tests.

### `Agent W`: `packages/wire/**`
* Remove `bundle.swap` from `WireClient` and `frame.wire.ts`.
* **Own the canonical snapshot+tail+cursor pull loop** (`collectSnapshotPages`, `progressingSnapshotCursor`, `createChangefeedPoller`) so `ext-sdk`, `capcli-ext-fs`, and examples stop reimplementing cursor-progress guards and pagination convergence.
* Re-export protocol's `decodeChangefeedEntry` / `decodeChangefeedRowEntry`? **No** (no pass-through re-export!) — consumers import those directly from `@capcli/protocol`.
* Provide a reusable **typed IPC server frame router** (`createIpcServerRouter<TMethods>`) typed directly over `IpcRequestMap`/`IpcResponseMap` so `engine/bus-router.wire.ts`, `io-server/server.wire.ts`, and `sql-view-server/server.wire.ts` share one dispatch/auth/frame implementation.
* Provide a reusable **typed IPC peer request helper** (`callIpcPeer<M>`) so `engine/bus-peers.wire.ts` stops hand-rolling framing/decode/error wrapping.

**Acceptance (`Agent W`):** `wire` has zero `bundle.swap`, exports typed router + peer caller + snapshot/tail loop, zero `node:*`/`bun:*`, Node `>=18` clean, 100% tests passing.

---

## 4. Wave 1A — Parallel Core Package Refactors

### `Agent S`: `packages/sdk/**`, `packages/ext-sdk/**`
* Align all SDK builder specs/options/fixtures/effects to Wave 0A canonical `snake_case` (`deliver_at`, `reply_to`, `cancel_key`, `dedup_key`, `partition_key`, `schema_ver`, `expect_effects`, `timeout_slot`, `timeout_ms`, `on_timeout`, `timeout_payload`, `cursor_of`, `on_batch`, `on_rebuild`, `on_bundle_change`, `on_checkpoint`, `clear_quarantine`). Zero camelCase compat aliases.
* **Slash phased-builder type bloat without losing the fluent API**: replace the 4 massive boolean-record type-state machines (`CellBuildPhase`, `ViewPhase`, `SinkPhase`, `ExternalViewBuildPhase`, `ResourceBuildPhase`) with minimal linear step-interface chaining (`Step1 -> Step2 -> Step3 -> Build`, preserving `doc`, `state`, `partition_key`, `mutate: never` on `stateless`, and `build()` safety) — cutting ~60% of `builder.phase.types.ts` / `builder.types.ts` / `ext.types.ts` LOC.
* Note: keep `ext-sdk -> sdk` (since `ext-sdk` exposes `s` for extension authors — `kv-index.ext.ts`, `graph.ext.ts`), unless `s` itself moves to `protocol` (out of scope for Tier 1).
* **`ext-sdk/runner.wire.ts`**: replace hand-rolled `collectSnapshotPages` / `progressingSnapshotCursor` with `@capcli/wire`'s shared loop.
* **`ext-sdk/ext.types.ts`**: split test-harness types (`MemoryWireTransport`, `ExtensionHarness`, `JournalPushControls`, `TestExtensionOptions`) out into `test-harness.types.ts` (exported via `./test` subpath **only** — zero test-double types in production `.` export).
* **`sdk/worker.wire.ts`**: document/keep throwing `resource`/`scenario`/`externalView` stubs strictly scoped to `worker` condition (or check if bundler tree-shakes without them and delete if unused).

**Acceptance (`Agent S`):** `ext-sdk` `src/` ≤ ~1,300 LOC; `sdk` `src/` ≤ ~1,600 LOC; `tsconfig.worker.json` (`types: []`) builds clean; `ext-sdk/test` isolated from `.`.

### `Agent E`: `packages/engine/**`
* Add `"@capcli/wire": "1.0.0"` to `packages/engine/package.json` (acyclic! `wire` depends on `protocol` only).
* **Delete hand-rolled IPC framing** in `bus-peers.wire.ts` and `bus-router.wire.ts` — route through `@capcli/wire`'s `callIpcPeer` and `createIpcServerRouter`. Delete duplicate `VaultIpcMethod` (use `VaultMethod` from `@capcli/protocol`). Delete `bundle.swap` handler from `bus-router.wire.ts`.
* **Absorb `thrash.wire.ts`** from `governance` into `engine/permit.wire.ts` (severs `surface → governance` hot-path coupling on denied requests).
* **Kill `StoreTableOwner = "pending_applies"` raw-SQLite leak**: expose a typed `PendingApplyRepo` (6 narrow CRUD methods — `insert`, `get`, `list`, `countForRoot`, `transition`, `refreshBase` — returning `QueuedApplyRow`, containing zero policy/gate logic, zero `write_seq` bump) inside `engine`. Delete `withTableOwnerDb` and `StoreTableOwner` entirely so `SqliteSession` **never** leaves `engine` except `withReadonlyViewDb` (for `sql-view-server`).
* **Kill `WeakMap` encapsulation theater** (`store-txn.wire.ts`): `EngineStore` owns private `#session` or closure-scoped access inside a single `store.wire.ts`; stop pretending `WeakMap` hides what `withStoreDb` exposes.
* **Fix crypto consistency**: replace all `*Pure` imports (`hmacSha256HexPure` in `dispatch-claim.wire.ts`, etc.) with native `@capcli/runtime` crypto.
* **Move `formatAmzDateCore`** into `s3.core.ts`.
* **Kill `internal?: { callerModule?; deferModuleDenial? }` out-of-band tunnel**: make `caller_module?: string` an explicit typed field on internal dispatch context, zero deferred denial hacks.
* **Split `prepareTurnExecution`**: two distinct functions (`prepareLiveTurn` and `prepareDryRunTurn`) — zero overloaded union return type.
* **Consolidate micro-splits & context bags**: merge `dispatch-*` (`9 → 3`: `admit.wire.ts`, `exec.wire.ts`, `dispatch.core.ts`), `store-*` (`6 → 2`: `store.wire.ts`, `store-schema.core.ts`), `bus*` (`4 → 2`), `permit*` (`3 → 2`), `server-*` (`3 → 2`). Collapse `RawAdmissionRows`/`AdmissionContext`/`RawTurnRows`/`ClaimedTurnContext` (7 sub-objects) into lean flat structs.
* **Rename/clarify `server-launch.wire.ts`**: no phantom `supervisor.wire.ts`. Keep `assertTopologySupportedCore` rejecting `"sharded"` explicitly.
* **Unify `waitForCommitSeq` / drain loops** via one `waitForCondition(store, pred, timeoutMs, clock)` helper in `wait.wire.ts`.
* **Fix `log.wire.ts` zstd amplification**: only decompress `post_state_zst` **after** all cheap SQL/metadata/taint filters pass (and skip decompression when already evicted to `post_state: null`).

**Acceptance (`Agent E`):** Zero `decodeIpcFrames`/`encodeIpcFrame`/`VaultIpcMethod`/`StoreTableOwner`/`withTableOwnerDb`/`*Pure` imports/`bundle.swap` in `engine`; `engine` `src/` ≤ ~8,500 LOC, ≤ 28 files; all tests pass.

### `Agent I`: `packages/io-server/**`
* Replace local `VaultMethod` with `@capcli/protocol`'s `VaultMethod`.
* Replace `encodeBase64Pure` / `sha256HexPure` with `@capcli/runtime` native crypto (`vault.wire.ts`, `secret-leak.core.ts`).
* **Delete `settleOnceHost` band-aid** (`io-authorize.wire.ts`): make `io-exec.wire.ts` settle along exactly one terminal exit path per attempt (single `try/catch` returning the settlement value, one `host.settle(...)` call).
* Reuse `@capcli/wire`'s `createIpcServerRouter` in `server.wire.ts`.
* Keep `secret-leak.core.ts` 14-form DLP intact (Tier 1 zero-regression — see §8 `[OPT-CUT]` if trimming).
* Merge tiny single-function files (`vault-files` + `vault-policy` + `vault` → `vault.wire.ts` + `vault.core.ts`; `io-authorize` + `io-sim` + `io-exec` + `io` → cohesive `io.core.ts` + `io.wire.ts`).

**Acceptance (`Agent I`):** Zero `settleOnceHost`, zero `*Pure` crypto, zero duplicate `VaultMethod`; `io-server` `src/` ≤ ~2,100 LOC, ≤ 10 files; all tests pass.

### `Agent V`: `packages/sql-view-server/**`
* Reuse `@capcli/wire`'s `createIpcServerRouter` in `server.wire.ts`.
* Delete redundant `executeSqlViewQueryInput` wrapper (single `executeViewQuery(db, def, input)` signature).
* Replace `encodeBase64Pure` with `@capcli/runtime`'s `encodeBase64`.
* Replace custom `waitForCommitSeq` polling with shared backoff/wait utility (`afterMs`).
* Keep `:scope_key` unconditional overwrite, `limit + 1` keyset paging, `stripSecretColsCore`, and `assertReadonlyViewSql` intact.

**Acceptance (`Agent V`):** Single `executeViewQuery` entry, zero `*Pure` crypto, all tests pass.

### `Agent C`: `packages/client/**`
* **Single CLI/MCP parsing & help ownership**:
  * Merge `scanBinMeta`, `parseMetaAction`, `parseShellInvocation` into **one** argv pass using `@capcli/protocol`'s unified `CLI_COMMAND_SPECS`/`CLI_FLAG_SPECS`.
  * **Absorb `formatErrLine`, `renderHelpTextCore`, `pageHelpTextCore`** from Wave 0A `protocol` — handle **both** CLI `--help` and MCP `help: true` directly inside `client` (`mcp-jsonrpc.wire.ts` + `control-emit.wire.ts`).
  * **Stop triple command round-tripping**: emit canonical `TransportInvocationInput` directly from `parseShellInvocation` — delete intermediate `ShellInvocation` → `TransportInvocationInput` re-translation duplication in `cli-serve.wire.ts`.
* Unify `parseBind`, `normalizeBindAddr`, `parseMcpHttpAddr` onto `@capcli/protocol`'s `parseBindAddr`.
* Collapse tiny formatter files (`format-inspect`, `format-line`, `format` → 2 files max).
* Document/make explicit `syncRemoteWorktree` (`worktree-sync.wire.ts`) so read-only calls never unexpectedly mutate client workspace files.

**Acceptance (`Agent C`):** Zero `@capcli/engine`/`governance`/`surface`/`sdk` deps; owns help + error-line formatting for CLI and MCP; `client` `src/` ≤ ~2,000 LOC, ≤ 18 files.

### `Agent X` *(Conditional — only if `extensions/capcli-ext-fs` exists in checkout)*
* Replace `index-state.wire.ts`'s `progressingIndexCursor`, `decodeRowEntry`, `decodeTailEntry`, `intField`, `strField` with `@capcli/wire`'s snapshot/tail loop and `@capcli/protocol`'s `decodeChangefeedEntry` / `reqInt` / `reqStr`.
* Replace `schema.core.ts`'s `ownValue` and `write-plane.wire.ts`'s `joinPath` with `@capcli/protocol` / `@capcli/runtime`.
* Consolidate `CodecError`/`FsNamespaceError`/`FsWriteError`/`FsTransportError`/`XdrError` onto one typed `FsDiagError` carrying `DiagCode` + `nfsStatus`.
* Fix documented defects:
  * **Buffer/baseline split-brain**: either refuse `READ` of buffered path from skipping baseline tracking cleanly or document single atomic CAS semantics — remove the "rename aside, read, rename back" hack requirement.
  * **Bound `FsStateIndex.rows`** (or document explicit memory ceiling + clear view cache *per cell_type/dependency*, not globally on unrelated writes).
  * **Eliminate `max_taint` contradiction** (match `docs/extension/capcli-ext-fs.md` §3 — fail closed if v1 is `clean_only`, OR honestly document `max_taint: "untrusted"` across §2–§4).

---

## 5. Wave 1B — Governance (`Agent G`: `packages/governance/**`)

* **Delete `thrash.wire.ts`** (now in `@capcli/engine`).
* **Delete `bundle.swap` seam**: remove `BundleSwapSeamInput`, `BundleSwapCallback`, `ApplyBundleSwapSeam` from `cutover.wire.ts` and `apply.wire.ts`. Cutover calls `engine`'s `commitCutoverAtomic` directly — one code path.
* **Use `engine`'s `PendingApplyRepo`** in `pending-apply.wire.ts` (zero `SqliteSession` import in `governance`!).
* **Single module resolver**: consolidate `modules.core.ts`, `diff.core.ts`'s `moduleStampsOfRegistry`/`moduleGroupingOfRegistry`, and `contracts-dts.core.ts`'s `entityVisibleCore` onto **one** resolver over `modules[].exports`. Delete `checkSelfDeclaredStampCore` (redundant self-stamps eliminated in Wave 0A).
* **Eliminate verify≠apply mutation**: `verify` emits canonical proven view SQL once; `apply` verifies the hash and signatures **without** mutating/re-emitting bundle contents (`verifyReproveAndSignBundle` becomes `verifyAndSignBundle`, hash-identical to `verify` output).
* **Shrink `sql-parse`/`sql-check`/`sql-proof` (~40–50% cut, zero security loss)**:
  * Reuse `@capcli/protocol`'s minimal `:param`/comment scanner (delete duplicate lexer loop in `sql-parse.core.ts`).
  * Let SQLite's `readonly` + `EXPLAIN` validate syntax/tables/column types where possible; keep the minimal static proof strictly covering what SQLite cannot: single-`SELECT`/`WITH` whitelist, `:scope_key` guard, zero `@secret` `json_extract` paths anywhere in AST, zero whole-`json_state` projection, `LIMIT :limit`, and canonical projection metadata (`key_col`/`priority_col`/`fence_cols`/`volatile_cols`).
* **Shrink `ast-purity`/`ast-alias`/`ast-util`/`ast-metrics`** (drop redundant noise/dead alias branches while keeping import allowlist, static module-literal `ctx.send`/`ctx.io`/`s.ref` targets, `async`/`Date.now`/`Math.random` checks, `inferCellRightsCore`, and `lib/` ceilings).
* **Collapse `bundle*` (`9 → 3`: `bundle.core.ts`, `bundle.wire.ts`, `bundle-trust.wire.ts`)** and `verify*` (`6 → 3`).
* **Update `cutover.wire.ts`/`apply.wire.ts`** to canonical `snake_case` `ApplyOptions` and `engine`'s `waitForCondition` instead of local `drainLeasedTurns` sleep loop.

**Acceptance (`Agent G`):** Zero `thrash.wire.ts`, zero `SqliteSession` import, zero `BundleSwapSeam`/`ApplyBundleSwapSeam`, zero `checkSelfDeclaredStampCore`, verify output SHA-256 === applied bundle SHA-256; `governance` `src/` ≤ ~6,000 LOC, ≤ 26 files.

---

## 6. Wave 1C — Surface & CLI (Sequential: `Agent U` → `Agent B`)

### `Agent U`: `packages/surface/**`
* **Sever `surface → governance` hot-path coupling**: `denial.wire.ts` imports `recordDenialAndCheckThrash` from `@capcli/engine` (not `governance`).
* **Single command dispatch**: consume Wave 0A's unified verb table directly in `dispatch.wire.ts`; delete redundant re-validation, `buildPagedHelpResult`, and `renderHelpTextCore` imports (moved to `client`).
* **One module resolver**: shrink `surface-policy.core.ts`'s 8 module helpers down to a thin wrapper over the single SSOT resolver over `registry.modules[].exports`. Derive `module`/`visibility` when projecting `bundle.schema` instead of reading redundant entity stamps.
* **Kill mutable boot-cycle ref boxes** (`daemon-boot.wire.ts`): replace `supervisorRef`, `webhookRef`, and late-reassigned `let reloadWebhooks = async () => {}` with a two-phase immutable construction (`createDaemonServices()` returning typed callbacks wired once into `startRpc`/`startLoop`).
* **Consolidate `daemon-control.wire.ts` & `data.wire.ts` `blob.put`** onto one shared `uploadWorkspaceBlob` core handler (keep remote `blob.put` control verb working cleanly).
* **Move `loadRuntimeSnapshotFromStateDir` / `renderReadonlySvcMetrics`** out of `surface` ONLY if moving them to `engine` leaves zero `@dyffr` import in `__svc` child boot path (preferred: keep `svc` free of `@dyffr` / `surface`!).
* **Move `withSqliteRebuildLock`** from `runtime` into `sync-cache.wire.ts`.
* **Consolidate micro-splits**: collapse `surface` from `60 → ~26` cohesive files (`daemon.wire.ts`, `rpc.wire.ts`, `sync.core.ts`/`sync.wire.ts`, `init.wire.ts`, `verbs.wire.ts`, `bundle.wire.ts`, `projection.core.ts`/`projection.wire.ts`, `policy.core.ts`).
* **Fix `surface/assets-src/profiles/*/capcli-template.json` vs `entry.js` contradiction**: confirm `build-packages.wire.ts` bundles `extensions/*.ext.ts → private/extensions/<id>/entry.js` into `assets/` and keep `assets-src` free of hand-maintained `entry.js` copies.
* **Sync `surface/assets-src/sdk/GUIDE.md` handoff**: do NOT edit `GUIDE.md` here (`Agent D` owns it).

**Acceptance (`Agent U`):** Zero `src/` import of `@capcli/sdk`, zero `renderHelpTextCore`, zero `thrash` import from `governance`, zero `supervisorRef`/`webhookRef`/`let reloadWebhooks`, `surface` `src/` ≤ ~7,500 LOC, ≤ 28 files.

### `Agent B`: `packages/cli/**`
* Remove `@capcli/surface` import from `svc.wire.ts` (consume `loadRuntimeSnapshotFromStateDir` / `renderReadonlySvcMetrics` from `@capcli/engine` — `__svc io|view` subprocesses stay completely free of `surface`/`@dyffr`!).
* **Kill `$bunfs` import side-effect**: keep `src/index.ts` as a pure library barrel with **zero** CLI execution on import; trigger `runCliMain` solely from explicit `bin.wire.ts` / `remote-bin.wire.ts` entrypoints (`bun build packages/cli/src/bin.wire.ts --compile --outfile dist/capcli`). Verify `BUN_BE_BUN=1` worker execution still works cleanly.
* Update `channel.wire.ts` to new canonical `client` parse/help/error APIs.

**Acceptance (`Agent B`):** Importing `@capcli/cli` produces zero side effects; `svc.wire.ts` has zero `@capcli/surface` import; `cli` compiles `< 160 MiB` and boots cleanly under minimal `PATH="/usr/bin:/bin"`.

---

## 7. Wave 2 — Docs Canonicalization & Gate Upgrade (Parallel)

### `Agent D`: `docs/**`, `packages/surface/assets-src/sdk/GUIDE.md`
* **Fix every verified doc-vs-code lie & contradiction:**
  * Replace phantom paths `packages/engine/src/supervisor.wire.ts` → `server-launch.wire.ts` and `registry-projection.core.ts` → `caps-projection.core.ts`.
  * Fix `Signal` field count: **18 fields** (add `partition_key` to both the §1.2 table and §2.1 SQL schema).
  * Fix `runtime_meta` SQL schema: add `verified_bundle_sha` and `heartbeat_ts`.
  * Fix `TransportApp` owner (`@capcli/protocol`, not `@dyffr/contracts`) and `--format` parser owner (`@capcli/client`, not `protocol`/`cli`).
  * Fix `whoami` phantom verb (document `status` only).
  * Fix `.summary()` contradiction in `packages/surface/assets-src/sdk/GUIDE.md` (`.doc()` mandatory, `.summary()` optional — matching `CellManifest`).
  * Fix casing claim: wire/IPC/DB/registry/manifest/SDK-option contracts are `snake_case`; internal local TS function params/vars may be `camelCase`.
  * Fix `protocol` import rule in cells/lib (align `architecture.md` §1.1 with actual allowed runtime imports, or remove value imports from `demo.md` if AST gate bans them — match the live AST gate exactly!).
  * Fix `entry.js` provenance statement (`assets-src/profiles/<name>/` stores `extensions/*.ext.ts`; `build-packages.wire.ts` generates `private/extensions/<id>/entry.js` into `assets/`).
  * Fix "no comments" rule wording to explicitly list shebangs and SQL `-- @*` directives.
  * Fix "zero native deps" wording to explicitly acknowledge `bun:ffi` `dlopen` (`libc`/`advapi32`/`kernel32`) in `runtime/{lock,socket}.adapter.ts`.
  * Remove `presence-server` / `ephemeral:<chan>` vaporware, remove dead `bundle.swap` / `bundle:swap` references, remove `tx_seq` alias, remove deleted-symbol tombstones (`CliEnvelope`, `Affordance`, `formatJsonEnvelope`, `mapOutcomeExit`, `env_or_host_store`, `icacls`), fix broken edit `(rotation list);  Handlers`, fix misplaced `(44 closed diagnostic codes...)` line.
  * Fix `docs/extension/capcli-ext-fs.md`: fix `"exactly three"` daemon control verb wording (daemon also serves `blob.put` + `worktree.sync`), reconcile `max_taint: "untrusted"` vs `clean_only` §2–§4, remove `bundle.schema` stale-stamp language.
  * Fix `docs/capcli.landing-copy.md`: replace `[MOCK]` `~35 ms` / `> 200 turns/s` numbers with architecture targets (`≤ 2 s` / `100 turns/s unmeasured target`) or remove `[MOCK]` claims; flag `--profile gateway`/`--approve-over`/`--token-only` separately or replace with shipped commands; remove `"Open-source"` until owner adds a `LICENSE` (see §8).
  * Fix `docs/capcli.demo.md` **completely**: add `views/risk_policy_current.sql` to §1 & §5; add `["reserved", "reserved"]` to `stripe_intent_ready.transitions`; add `cancel_intent` to `--ops`; include `contracts/views/**/*.ts` & `extensions/**/*.ts` in `tsconfig.json`; fix `can_invoke` counts (`escrow_order` = 10 msgs, `ledger` = 4 msgs); include `fraud_refunds_captured_order` in rendered fixture output; fix `acct_1` `tier="standard"`; remove silent `try/catch { return undefined }` in `readBuyerRisk`/`readRiskPolicy`.
* **De-duplicate docs (`6 → 3` canonical docs + generated graph):**
  * Consolidate `capcli.architecture.md` + `capcli.project-structure.md` into `docs/SPEC.md` (single statement per rule — **one** NTFS ACL note, **one** `outbox.authorize` section, **one** `ServerHealth` section, **one** `EngineStore` section). Keep `docs/extension/capcli-ext-fs.md`, `docs/capcli.demo.md` (verified against code), `docs/capcli.landing-copy.md`, and generated `docs/package-graph.md`. *(Or keep exact existing filenames if external links require them, stripping all internal 3–5× duplication.)*

### `Agent Q`: `scripts/gate/**`
* Fix **`docs-check.wire.ts`** to hard-fail on:
  * Any `packages/*/src/*.ts` path cited in `docs/` that does not exist on disk.
  * Any `SignalRecord` / `RuntimeMetaRow` field-count or column mismatch vs `docs/`.
  * Broken `demo.md` symbol/view/message-count drift.
* Add gate check: **`DIAGNOSTIC_META` must be a closed key-mapped record** (`satisfies Record<DiagnosticCode, ...>`), never index-based lookup.
* Add gate check: **single IPC owner** — forbid `decodeIpcFrames`/`encodeIpcFrame`/`decodeIpcRequestFrame` outside `@capcli/protocol` and `@capcli/wire`.
* Add gate check: **zero `*Pure` crypto imports** inside `engine`, `io-server`, `sql-view-server`, `governance`, `surface`, `client`, `cli`.
* Add gate check: **soft/hard file-size ceiling** (`warn > 400 LOC`, `fail > 600 LOC` for non-generated `src/` files; `protocol` total cap `<= 7,000 LOC`, `engine` `<= 9,000 LOC`).
* Relax over-fragmenting gate rules that forced 60-file sprawl (still block `any`, `as`, `!`, comments, cycles, raw builtins outside `runtime/*.adapter.ts`, raw `SqliteSession` outside `engine`, and `export *`).
* Keep `package-graph.wire.ts` deterministic and emitting exact counts.

---

## 8. Owner-Only Decisions (Agents Must NOT Decide Unilaterally)

Check `[x]` **before** spawning agents if you want any of these Tier 2 cuts / legal decisions:

- [ ] **`[OPT-CUT]` Replace `@dyffr/*` + `surface_sync.db` (`−3.5k to −4.5k LOC`)** with direct `write_seq` content-hash ETag deltas (breaks `@Scope/State:CAS~ViewSig` token & Merkle `--have` contract).
- [ ] **`[OPT-CUT]` Replace S3 binary `WalMirror` (`−2.5k to −3.5k LOC`)** with periodic zstd `VACUUM INTO` snapshot upload (breaks zero-RPO `mirror_sync: true` & ~100ms chunk streaming).
- [ ] **`[OPT-CUT]` Collapse packages `12 → 5`** (`protocol`, `runtime`, `sdk`, `kernel`, `surface`) — changes published npm package names.
- [ ] **`[OPT-CUT]` Eject `openapi-*` / `resource-codegen` (`−1k LOC`)** from compiled binary into a standalone dev tool (removes `init resource --openapi --fetch` from `dist/capcli`).
- [ ] **`[OPT-CUT]` Trim `secret-leak.core.ts` (`−0.3k LOC`)** from 14 encodings to `raw | json_escaped | hex | base64 | url_encoded`.
- [ ] **`[OPT-CUT]` Drop `Node >=18` zero-dep sync pure crypto** on `protocol`/`sdk` (deletes `sha256.core.ts` / `encodeBase64Pure`, uses `node:crypto`).
- [ ] **`[LEGAL]` Add `LICENSE` file + `"license"` field** across all 12 `package.json` manifests (required before publishing or calling the repo `"Open-source"`).

---

## 9. Wave 3 — Convergence & Verification Gate (Coordinator)

Run sequentially; **every command must exit 0**:

```bash
bun run scripts/gate/package-graph.wire.ts
bun run lint
bun run typecheck
bun run gate --strict --full
bun run test                      # >= 90% aggregate coverage; verify per-file table
bun run build
bun run verify:pack
bun run compile                   # twice; confirm identical SHA-256 across dist/**/* + dist/capcli, size < 160 MiB
env -i PATH=/usr/bin:/bin ./dist/capcli --help
git status --porcelain            # must be empty after clean rebuild
```

### Final Exit Criteria
1. `docs/package-graph.md` confirms: **Tier 1:** `<= 49,000` `src/` LOC, `<= 165` `src/` files (**Tier 2:** `<= 35,000` LOC).
2. Zero grep hits across `packages/*/src/`: `bundle\.swap`, `VaultIpcMethod`, `StoreTableOwner`, `withTableOwnerDb`, `settleOnceHost`, `ApplyBundleSwapSeam`, `BundleSwapSeamInput`, `checkSelfDeclaredStampCore`, `domainForIndex`, `assertBundleSha64`, `supervisorRef`, `webhookRef`, `executeSqlViewQueryInput`, `operatorHttpRequestWithDeps`.
3. Zero grep hits across `docs/`: `supervisor\.wire\.ts`, `registry-projection\.core\.ts`, `tx_seq`, `CliEnvelope`, `Affordance`, `formatJsonEnvelope`, `mapOutcomeExit`, `env_or_host_store`, `17 fields`, `presence-server`.
4. All 12 CLI verbs, 8 MCP tools, 9 `verify` stages, `isolated` peer boot (`__svc io|view`), and `demo.md` escrow scenario pass end-to-end.
```
