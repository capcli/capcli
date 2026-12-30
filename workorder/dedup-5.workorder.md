 — Day-1 Canonical Consolidation

**Target:** Cut ~30–40% LOC (~18k–23k lines off **58,635 LOC / 413 files**), eliminate all duplication/aliasing/drift/doc-lies, and replace fragile syntax gates with real structural gates — **zero backward compatibility, zero behavioral regression.**

---

## 0. Non-Negotiable Laws (Every Agent)

1. **Zero backward compat.** Never keep old names, deprecated params, dual paths, legacy fallbacks, or migration shims. Rename once and update every caller in the owning wave.
2. **Zero aliasing & zero pass-throughs.** No `export type A = B`, no empty `interface A extends B {}`, no suffix-laundering (`foo` ↔ `fooCore`), no 1-line error wrappers (`jcsFail`, `sqlFail`, `sigFailCore`, `failResource`, `failEffect`, `failScenario`, `drift`, `aclError`, `upstream`, `invalid`), no hollow forwarding stubs.
3. **Strict layer separation (zero leaks):**
   - `*.types.ts`: closed domain shapes only. Zero runtime imports, zero duplicate inline twins.
   - `*.core.ts`: pure sync transforms only. Zero IO, zero `async`, zero SQL, zero env, zero mutable module state.
   - `*.adapter.ts`: sole raw IO/OS/builtin leaves (`node:*`/`bun:*` strictly in `packages/runtime/src/*.adapter.ts`; `bun:sqlite` strictly in `sqlite.adapter.ts`). Zero business/policy/formatting logic.
   - `*.wire.ts`: orchestration, IO composition, SQLite table ownership (explicit `nowMs: number`, `{ SqliteSession }` only for table owners). Zero raw builtins.
   - Package boundaries: `protocol` (0 deps, sync-pure, Node `>=18`, `types: []`), `sdk` (0 ext deps, `worker` pure), `ext-sdk` (strict leaf, 0 reverse imports), `@dyffr/*` confined to `surface` (`codec`, `contracts`, `merkle`, `viewsig`) + `client` (`contracts`), `cli` has **0 `@dyffr` and 0 `@capcli/engine`**, `surface -> @capcli/sdk` is asset-only (`0 src/` imports).
4. **Invariants that MUST NOT change:** `capcli.db` schema v4 (`user_version = 4`); `IpcMethod` wire framing; `capcli-ext-fs` seams (`bundle.schema`, `log.snapshot`, `log.tail`, `emit --wait` returning `commit_seq` + `state_epoch`); `isolated` OS sandbox fail-closed (no silent fallback on Windows or missing `bwrap`/`sandbox-exec`); `bumpMutationSeq` sole sequence owner; `readActiveRegistry(store)` sole registry accessor; `protocol/src/sha256.core.ts` (worker `ctx.uuid()`) & `utf8.core.ts` (`types: []`).
5. **No scope crossing.** Agents edit only files inside their lane. Cross-lane signature changes are locked in **Wave 0** and never improvised in Wave 1.
6. **Zero non-exported prop-drilling interfaces.** `isolatedDeclarations: true` only requires explicit types on **exported** bindings; let TS infer internal helper types.

---

## 1. Decision Locks (Set Before Spawning Wave 0)

| # | Decision | Canonical Choice (Day-1 Default) |
|---|---|---|
| D1 | Casing across `sdk` / `ext-sdk` vs `protocol` | **Option A (Recommended):** `snake_case` everywhere — delete all camelCase shadow structs (`requireClean`→`require_clean`, `baseUrlRef`→`base_url_ref`, `callsPerMin`→`calls_per_min`, `taintPolicy`→`taint_policy`, `simMock`→`sim_mock`, `ExtCursor`/`QueryCtx`/`ResolvedSource` uniform `snake_case`). Matches `project-structure.md` §5 literally and deletes normalizer bloat. *(If rejecting A: explicitly document camelCase SDK DSL as intentional in `project-structure.md` §5 and remove the "no camelCase shadow" claim.)* |
| D2 | Windows key ACL verification (`sync-key.wire.ts`) | **Delete `icacls` parsing/enforcement** from `surface/src/sync-key.wire.ts`; operator owns `<state>/private/` NTFS ACLs identically to `vault.key` and `root.key`. Matches `project-structure.md` §5.2 & `architecture.md`. *(If rejecting: move ACL logic to `runtime` and rewrite both docs.)* |
| D3 | Governance cutover seam | **Single seam:** `commitCutoverAtomic` in `engine` invoked directly via `EngineStore` in embedded mode, and wrapped by `bundle.swap` IPC only for out-of-process callers. Delete `engine/src/cutover.wire.ts` extra hop. Update `architecture.md` §0 to state this explicitly. |
| D4 | `prepack` when `build-packages.wire.ts` is missing | **Exit `1` everywhere** (matches `project-structure.md` §2.6). Fix `architecture.md` §0's "no-op" lie. |
| D5 | `scripts/build-packages.wire.ts` anchor generation | Emit manifest hashes to `assets/` JSON (or explicit `bun run anchors` step); **never mutate tracked `packages/*/src/*-anchor.core.ts` during `build`**. |

---

## 2. Wave 0 — Baseline Capture, Gate Unblock & Canonical Primitives (Serial, 1 Agent)

**Write scope:** `packages/protocol/**`, `scripts/gate/layers.core.ts`, `scripts/gate/quality-checks.core.ts`, `scripts/gate/law-checks.core.ts`, `scripts/gate/layer-contracts.core.ts`, `scripts/gate/type-checks.core.ts`.

### 2.1 Capture Regression Snapshots (Read-only, store outside repo `/tmp/capcli-baseline/`)
- `capcli help` + `capcli help <verb>` for all 12 verbs (byte-exact).
- Representative `registry.json`, `contracts.d.ts`, `bundle.schema`, `log.snapshot`, `log.tail`, `emit --wait` JSON payloads.
- Confirm green baseline: `bun test`, `bun run verify:pack`, `bun run compile`.

### 2.2 Unblock Gates for Consolidation (Do NOT weaken real security/purity checks)
- `layers.core.ts`: allow cohesive subdirectories inside `packages/*/src/` (remove flat-dir `CANONICAL_CODE_PATHS` jail); allow `.txt`/fixture assets inside `test/`.
- `quality-checks.core.ts`: remove `<= 10` local imports, `<= 12` branches? *(raise to 20 or remove)*, `fewest-loc` (`const x = ...; return x;` & `else`-after-return), `oneline-first`, and `no-silent-stubs` on base-case empty returns; restrict `STUB_PATTERN` to comments/identifiers, not user-facing strings.
- `law-checks.core.ts`: delete hardcoded `DIAGNOSTIC_CODES.length !== 44`; scope `"dyffr"` / `"vault.key"` / `"SKILL.md"` bans to imports/identifiers/paths, not prose strings.
- `layer-contracts.core.ts`: raise/remove `<= 36` exports cap on `*.core.ts`; fix dead branch in `varAliasIssue`.
- `type-checks.core.ts`: fix `safeCheck` to report `RangeError` as a gate error instead of swallowing it.

### 2.3 Build Canonical Shared Contracts in `packages/protocol/`
Export cleanly from `packages/protocol/src/index.ts` (zero old names retained):
1. **`decodeStruct(raw, spec, fail)`** in `decode.core.ts` — closed-key, table-driven decoder supporting required/optional/nullable/enum/int/array/nested structs. Delete `optionOf`/`optionStr`/`optionBool`/`optionFlag`/`optionNum`/`optionList`/`optionEnum` from `command-wire.core.ts` (use `decodeStruct`).
2. **Single error payload type + builder** in `errors.core.ts`: `RpcErrorPayload` (`{ code, message, retryable, trace_id?, retry_after_ms?, expected?, actual?, op_id? }`) + `toErrorPayload(err)`. Delete duplicate `IpcErrorPayload` drift (keep `ipc.types.ts` importing/referencing `RpcErrorPayload` directly).
3. **Single canonical types (exported once):**
   - `WebhookEntry` (resource, targetSchema, requireClean) — single owner for both `io-server` & `surface`.
   - `OutboxGeneration` (`{ attempts, leased_until }`) — single owner.
   - `WorkerSandboxMode` — single owner (`runtime` imports it, never redefines).
   - `Taint` — single owner (ban inline `"clean" | "untrusted"` everywhere).
   - `ServerStatus` — single owner (`ServerEntry` & `ServerProjection` derive strictly from `ServerHealth` / `ServerStatus`).
   - `VaultScanResponse` — single owner.
   - `TlsOptions` / `TlsConfig` — unified base across `runtime`/`io-server`/`client`/`surface`.
   - `metrics_token` — single field name everywhere (kill `metricsToken` vs `metricsBearerToken` split).
   - `normalizeVaultBackendCore` moved into `protocol` (shared by `engine` & `io-server`).
   - `createSemaphore(max)` (or async mutex/gate) — move to `runtime` in Wave 1 if async timers needed; keep pure type contract in `protocol`.
   - `sortRecordEntries` / `sortRecord` folded into `object.core.ts`.
   - `approval-gate.core.ts`, `io-reply.core.ts`, `meta-tags.core.ts`, `state-dir.core.ts`, `prefetch.core.ts`, `token-cage.core.ts`, `root-config.core.ts` folded into their cohesive domain files (e.g. `ids.core.ts`/`path.core.ts`, `wire-decode.core.ts`, `schema-traverse.core.ts`, `resource-validate.core.ts`, `system-manifest.core.ts`) — zero 1-function orphan files!
4. **Single `SchemaNode` traversal & classifier** in `schema-traverse.core.ts` (`classifySchemaField`, `unwrapSchemaMeta`) + single **`decodeSchemaMetaMapCore`** in `schema-decode.core.ts`.
5. **Single `resolvePartition(input, mode)`** in `partition.core.ts` — replace all 7 `resolve*Partition` wrappers (`admission | dry_run | turn | claim | insert | fixture | fence`).
6. **Single `encodeKeysetCursor` / `parseKeysetCursor`** in `view-def.core.ts` (supports scalar and composite `priority:key`).
7. **Single CLI/Transport command spec** in `cli-flags.core.ts` + `cli-verbs.core.ts` — convert the 10 `validate*Core` functions into declarative flag/context/combo rule tables; remove `style` presentation variants from `assertClosedKeys`; drop `protocol/src/protocol.types.ts` duplicate `JsonSchemaProperty` (keep one canonical `CliJsonSchema` matching `@dyffr/contracts` shape or define mapping solely in `client`).
8. **Single `assertSafeEgressUrl` policy** in `ssrf.core.ts` covering both HTTP egress and S3 URL validation.
9. **Exit gate:** `bun run build` for `protocol` passes cleanly (callers break intentionally until Wave 1 finishes).

---

## 3. Wave 1 — Parallel Package Consolidation (7 Simultaneous Agents)

**Disjoint ownership:** each agent writes ONLY inside its assigned package directory(ies). No agent edits `protocol/`, `scripts/`, or `docs/`.

### Agent A — `packages/runtime`
- **Delete `compose.wire.ts` bloat:** inline default deps on all single-adapter `*WithDeps` exports (`tls`, `sqlite`, `crypto`, `socket`, `http-server`, `stream`); keep at most one minimal cross-adapter binding module (or relax `adapter -> adapter` inside Wave 0 and delete `compose.wire.ts` outright).
- **Fix misplacements:**
  - Move `writePrivateKeyFileAtomic` from `crypto.adapter.ts` → `fs.adapter.ts` (crypto owns crypto; fs owns fs).
  - Replace `withSqliteRebuildLockWithDeps` custom lockfile (`sqlite.adapter.ts`) with `acquireExclusiveFileLock` (`lock.adapter.ts`).
  - Collapse `OperatorFetchTls` into `OperatorHttpTls` (reusing `protocol`'s `TlsOptions`).
  - Import `WorkerSandboxMode` from `@capcli/protocol` (delete duplicate).
  - Merge `stderrLog` + `writeStderrJsonLog` (`process.adapter.ts`) → single `writeStderrJsonLog`.
- **Decompose `sandbox.adapter.ts`:** split store-isolation check (`detectStoreIsolation`) from spawn builder; extract one shared OS-sandbox builder parameterized for `worker` vs `server` (zero duplicated Linux/macOS command logic).
- **Shared socket + HTTP policy helpers:**
  - Expose one framed/line Unix-socket request helper (built on `SocketWriter`) for both `ipc-transport.wire.ts` and `client/src/rpc-socket-client.wire.ts`.
  - Expose one `loadTlsEnv` + `startPolicyHttpServer` auth/error helper consumed by `rpc-http`, `mcp-http`, and `webhook-http`.
  - Export `createSemaphore(max)` / `createAsyncLock()` (replaces `verify-gate`, `rpc-gate`, `createMirrorLock`).
- **Delete the 7 `index.ts` raw-builtin renames** by renaming directly at the owning adapters.

### Agent B — `packages/sdk`, `packages/ext-sdk`, `packages/wire`
- **Apply Decision Lock D1** (`snake_case` unification across `sdk` & `ext-sdk`, deleting camelCase shadow structs & mapping boilerplate in `cell-normalize.core.ts`, `resource.core.ts`, `external-view.core.ts`, `define.core.ts`).
- **Unify builders:** extract one `makePhasedBuilder` core (used by `cell`, `resource`, `externalView`, `viewExtension`, `sinkExtension`). Zero duplicate `makeBuilder`/`next`/`isPhased*Builder`.
- **Reuse `sdk` guards in `ext-sdk`:** delete duplicate `isFn`/`isSchemaNode`/`strictStringArray` in `ext-sdk/src/define.core.ts`; import from `@capcli/sdk` / `@capcli/protocol`.
- **Delete `sdk/src/builder.phase.types.ts` dupes:** reuse `PrefetchParamBinding` from `@capcli/protocol`.
- **Slim `wire/src/client.wire.ts`:** replace `closed`, `reqNullableStr`, `reqNullableInt`, `reqPresent` with `protocol`'s `decodeStruct`; replace `WireRpcError` inline payload (`frame.wire.ts`) with `protocol`'s `RpcErrorPayload` / `toErrorPayload`; replace `cursor.core.ts` hand-rolling with `decodeStruct` + `parseKeysetCursor`.
- **Reuse `protocol` `decodeSchemaMetaMapCore` & `parseKeysetCursor`** in `ext-sdk/src/test-harness.wire.ts` and `ext-sdk/src/query.wire.ts`.
- **Verify:** `sdk/tsconfig.worker.json` builds with zero `node:*` / `bun:*` and `types: []`.

### Agent C — `packages/engine`
- **Collapse micro-files (preserve table-owner purity):**
  - `blob-policy.core.ts` + `blob.wire.ts` + `blob-store.wire.ts` → `blob.wire.ts` (pure checks inline or `blob.core.ts` only if shared).
  - `wal-file.wire.ts` + `wal.core.ts` → cohesive `wal.wire.ts` / `wal.core.ts`.
  - `cutover.wire.ts` + `cutover-commit.wire.ts` → single `cutover.wire.ts` (per **D3**).
  - `metrics.wire.ts` folded into `metrics-table.wire.ts`.
- **Unify admission & simulation:**
  - Collapse `admitSignal` + `admitSignalWithoutVaultScanSync` (`dispatch-admit.wire.ts`) onto one `planAdmission` core + parameterized `vaultScan: VaultScanFn | null`.
  - Collapse `dispatch-simulate.wire.ts` prefetch/fence/worker orchestration into `prepareTurnExecution({ mode: "live" | "dry_run", ... })`. Keep `--dry-run` gate-skip + `would_deny` semantics exact.
  - Reuse `permit.core.ts` liveness predicate inside `dispatch-admit.core.ts` (`permitStateDenials`) and `outbox.wire.ts` (`outboxAuthorizeDenial`).
- **Break up `bus.wire.ts` & merge server-launch 3-way split:**
  - Merge `server-policy.core.ts` + `supervisor.wire.ts` + `bus.wire.ts` bin/env/cmd/stat validation into one `server-launch` module (`assertServerLaunchSpec`, `envForServerKind`, `resolveServerCmd`).
  - Split `bus.wire.ts` cleanly into `bus-router.wire.ts` (capability dispatch/IPC handlers) and `bus-peers.wire.ts` (process spawn/drain/restart). Delete duplicate `queryResultOf` (use `protocol/query-route.core.ts`) & `metaTagsOf` (use `decodeSchemaMetaMapCore`).
- **Kill dupes & wrong-layer imports:**
  - `store.wire.ts`: replace `sha256HexPure` with `runtime`'s `sha256Hex`.
  - `instance-config.core.ts`: use `protocol`'s `normalizeVaultBackendCore`, `decodeStruct`, and `assertSafeEgressUrl` (reused in `s3.core.ts` too).
  - `registry.core.ts` + `registry-schema.core.ts` + `bundle-manifest-parse.core.ts` + `mirror.core.ts`: rewrite with `decodeStruct`; delete `decodeSchemaMetaMapCore`, `sigFailCore`, `sigContractFailCore`, `mirrorIo`, `fenceMirror`, `fenced`.
  - `row-decode.core.ts`: delete `reqEnumCore`; use `decode.core.ts`.
  - `store.types.ts` + `cell-repair.wire.ts` + `log.core.ts` + `supervisor.wire.ts` + `worker.wire.ts` + `turn-commit.wire.ts`: replace `LogMaxTaint`, `RepairCellRow`, inline `OutboxGeneration`, inline `VaultScanResponse`, inline `ServerEntry.status`, inline `{ confidence, kind }` with `@capcli/protocol` types.
  - `fault.core.ts`: delete `IpcErrorPayloadCore`; return `protocol`'s `RpcErrorPayload` / `toErrorPayload`.
  - `signal-store.wire.ts` / `signal-claim.wire.ts` / `dispatch-simulate.wire.ts`: use `protocol`'s unified `resolvePartition`.
  - `outbox.wire.ts`: delete dead `claimPendingIoOutboxIds` if unreferenced; unify claim query shape across live and scenario outbox.
  - `store-boot.wire.ts`: support clean `readonly` / `existing` / `bootstrap` options so `surface`, `sql-view-server`, and `cli` stop writing raw DB openers.

### Agent D — `packages/io-server` & `packages/sql-view-server`
- **`io-server`:**
  - Unify `findVaultLeakCore` + `findVaultScanLeakCore` (`secret-leak.core.ts`) into ONE canonical scanner returning `{ kind, confidence } | null`.
  - Delete `WebhookServerEntry` (use `protocol`'s `WebhookEntry`); standardize `metrics_token` (per Wave 0).
  - Fold `vault-env.core.ts` into `vault-policy.core.ts`; use `protocol`'s `normalizeVaultBackendCore`; delete `isMissingVaultFileError` (use `protocol`'s `isEnoent`).
  - Pass `encodeBase64` / remove `encodeBase64Pure` in non-worker paths; reuse `protocol`'s `decodeStruct` & `assertSafeEgressUrl`.
  - Use `runtime`'s shared `startPolicyHttpServer` TLS/auth/error helper inside `webhook-http.wire.ts`.
  - Export clean reusable `classifyMockOutboxSettlement` helper so `governance/src/scenario-outbox.wire.ts` stops re-implementing mock settlement.
- **`sql-view-server`:**
  - Replace `openReadonlyDb` with `runtime`'s shared readonly SQLite opener (matching `engine`).
  - Delete `assertClosedEntryKeys` (use `decodeStruct`).
  - Delete `queryResultOf` duplicate (use `protocol`'s `queryRouteRequestOfParamsCore` + `viewEnvelopeOfQueryResultCore`).
  - Replace `formatCursor` with `protocol`'s `encodeKeysetCursor` / `parseKeysetCursor`.

### Agent E — `packages/governance`
- **Single-parse AST pipeline:** in `verify-compile.wire.ts`, parse each source file **once** into `ts.SourceFile` and pass it through `ast-purity.core.ts`, `ast-rights.core.ts`, and `ast-metrics.core.ts`.
- **Delete redundant wrappers/micro-files:**
  - Fold `bundle-sig-fs.wire.ts` → `bundle-fs.wire.ts`.
  - Delete `sorted-entries.core.ts` (use `protocol/object.core.ts`).
  - Delete `verify-gate.wire.ts` (use `runtime`'s `createSemaphore`).
  - Use `protocol`'s `decodeStruct` in `pending-apply.wire.ts` (delete `RawRow`), `bundler.core.ts`, and `loaded-cells.core.ts`.
  - Use `protocol`'s `SchemaNode` classifier inside `sql-proof.core.ts` (kill bespoke `schemaLookupAt`/`colTypeOfSchema`/`inferFieldClass` duplicates).
  - Replace `scenario-outbox.wire.ts` shadow settlement with `io-server`'s shared helper + `protocol`'s `OutboxGeneration`.
  - Replace `scenario-run.wire.ts` `parsePriorityCursorParams` with `protocol`'s `parseKeysetCursor`.
  - Remove `fail`, `ssrfFail`, `sqlFail`, `diag`, `fixtureDiag`, `failScenario` 1-line error wrappers — construct `createCapcliError` / `createDiagnostic` directly.
  - Honor **D3** single cutover seam in `cutover.wire.ts` + `apply.wire.ts`.
  - Reuse `engine`'s `resolvePartition` (delete `fixturePartitionKey` duplicate in `determinism.wire.ts`).
  - Replace `mapBounded` with `runtime`'s `createSemaphore` / bounded runner.

### Agent F — `packages/surface`
- **Delete `transport-options.core.ts`:** fold `@dyffr` `AxisFlags` extraction straight into `dispatch.wire.ts` and call `protocol`'s `parsedCommandOfWireCore`.
- **Apply Decision Lock D2:** delete Windows `icacls` parsing/exec code from `sync-key.wire.ts` (or move to `runtime` if D2 was inverted).
- **Flatten the 3-layer router:** collapse `lifecycle.wire.ts` + `dispatch.wire.ts` + `verb-dispatch.wire.ts` into one flat `dispatch.wire.ts` (+ small `lifecycle` helper only if needed).
- **Merge `loadDaemonRuntime` + `loadSvcRuntime`** into one `loadRuntimeSnapshot(store, stateDir)` and export a single `renderReadonlySvcMetrics(dbPath)` helper so `cli/src/svc.wire.ts` stops opening raw SQLite and duplicating SQL count queries (keeping `cli` free of `@capcli/engine`).
- **Kill redundant re-validation & micro-files:**
  - Delete `assertPermitArgShape`, `assertDataArgShape`, `assertEmitOptionCombos`, `assertStatusCombos`, `assertPendingApplyFlags` (now enforced solely in `protocol`'s declarative verb/flag tables).
  - Delete `help-page.core.ts` wrapper (call `renderHelpTextCore` directly), `webhook-entries.core.ts` (fold into `loadRuntimeSnapshot`), `replay-dlq.wire.ts` (fold into `emit`), `rights.core.ts` (fold into `permit`), `receipt.core.ts` (fold into `transport`), `caps-sync.core.ts` (fold into `caps-projection`), `skill.wire.ts` (fold into `skill.core` or `init`/`verify`).
  - Merge `bundle-dir.wire.ts` + `bundle.wire.ts` → 1 `bundle.wire.ts`; `archive.core.ts` + `archive.wire.ts` → 1 `archive.wire.ts`.
  - Collapse `emit` (6 → 2 files), `init` (5 → 2 files), `inspect` (5 → 2 files), `sync-*` (11 → 4–5 cohesive files; delete `resolveBaselinePrefixHitCore`/`resolveScopeMetaPrefixHitCore` wrappers and `SqlRowRecord` duplicate).
- **Reuse canonical primitives:**
  - `bundle-schema.core.ts` + `sync-entity-policy.core.ts`: reuse `protocol`'s `SchemaNode` classifier (keep `bundle.schema`, `log.snapshot`, `log.tail`, `emit --wait` epoch fields exact for `capcli-ext-fs`).
  - `args.core.ts`: reuse `parseKeysetCursor`.
  - `rpc-http.wire.ts`: reuse `runtime`'s `startPolicyHttpServer` TLS/auth/error helper.
  - `rpc-gate.wire.ts` + `createMirrorLock`: replace with `runtime`'s `createSemaphore` / `createAsyncLock`.
  - `daemon-control.wire.ts`: replace `assertControlPayloadKey` with `decodeStruct`; replace `isMissing`/`wrapBundleFsErr` with `protocol`'s `isEnoent` + `runtime`'s `wrapFsErr`.
  - `store.wire.ts`: thin over `engine`'s `openEngineStore` options; stop redundant double-verifying inside `hydrateBundleDir`.
  - `daemon-loop.wire.ts`: reuse shared backoff helper instead of hand-rolled `RetryState`.
  - `surface.types.ts`: delete `WebhookEntry` duplicate (import from `@capcli/protocol`), align `LineErrorFormatter`/`RpcServerHandle` with `RpcErrorPayload`.
  - Dedupe all repeated value imports (`init-workspace.wire.ts`, `daemon-boot.wire.ts`, `surface-apply.wire.ts`, etc.).

### Agent G — `packages/client` & `packages/cli`
- **One argv parser:** delete `client/src/cli-parse.core.ts`'s second parser (`parseTransportCommandArgv`, `coerceIntegerArg`, `coerceNumberArg`, `coerceBooleanArg`, `coerceScalarArg`, `coerceSchemaArg`, `parsePositiveInt`); drive both shell and transport CLI from `protocol`'s single `CLI_FLAG_SPECS`/`CLI_COMMAND_SPECS`.
- **Delete `client/src/cli-help.core.ts` wrappers** (call `renderHelpTextCore` directly).
- **Unify transport plumbing:**
  - `rpc-socket-client.wire.ts`: consume `runtime`'s shared Unix-socket framing helper (keep wire bytes identical!).
  - `mcp-http.wire.ts` + `rpc-http-client.wire.ts`: reuse `runtime`'s `loadTlsEnv` + `startPolicyHttpServer` helper; delete duplicate `envTls`/`rpcClientTls` and redundant `preflightTcpConnect`.
  - `mcp-tools.core.ts` + `rpc-error.core.ts`: use `protocol`'s `RpcErrorPayload` / `toErrorPayload`.
  - `inline-json.wire.ts` + `rpc-arg-resolve.wire.ts`: share one blob-aware payload resolver over `runtime/src/archive.wire.ts`.
  - `addr.core.ts` + `flag-values.core.ts`: remove thin double-wraps over `protocol`'s `parseBindAddr` / `normalizeRpcAddrCore`.
  - Dedupe `cli/src/channel.wire.ts` vs `client/src/remote-main.wire.ts` shell bootstrap.
- **`cli/src/svc.wire.ts`:** replace `renderReadonlySvcMetrics` SQL duplication by calling `surface`'s exported `renderReadonlySvcMetrics` (keeps `cli` dependency-free of `@capcli/engine` and `@dyffr/*`!). Make `__svc` contract explicit (only `io|view` if `surface` isn't a real peer).

---

## 4. Wave 2 — `scripts/` & `docs/` (2 Parallel Agents, After Wave 1 Compiles)

### Agent H — `scripts/`
**Write scope:** `scripts/**`, `.jscpd.json` (if removed/updated), `bunfig.toml`.
- **Fix broken mechanics:**
  - `gate.wire.ts`: use `ROOT_DIR` (never `process.cwd()`); build one `ts.Program` and reuse its `SourceFile`s in `comments.wire.ts` and `package-graph.wire.ts` (kill duplicate parsing).
  - `build-packages.wire.ts`: implement **D5** (stop mutating tracked `src/*-anchor.core.ts` during `build`); derive profile list from `assets-src/profiles/` directory entries; derive package build order topologically from `packages/*/package.json` (delete hardcoded lists duplicated across `shared.wire.ts`, `types.core.ts` ×2, `compile.wire.ts`).
  - `ci-minimal-verify.wire.ts`: use `delete env["CAPCLI_PERMIT"]` (never `= undefined`).
  - `test.wire.ts`: replace 4 silent `process.exit(1)` paths with explicit diagnostic messages; stop fragile table-scraping regressions.
  - `test-preload.wire.ts`: isolate temp dirs per PID/worker so `--concurrent` or prior crashed runs never permanently poison `tmpdir()`.
  - `report.core.ts`: delete `isShadowed` diagnostic hiding; emit clear actionable lines by default (no cryptic DSL).
  - `verify-pack.wire.ts`: replace multiline regex `checkBareImports` with AST scan; isolate tamper probes in fresh copied temp dir (crash-safe).
  - `lint-biome.wire.ts`: fall back to `biome` on `PATH` when local binary absent.
  - `scripts/` dogfooding: consolidate duplicate `walk`/`copy`/`rm`/`sha256Hex`/`spawn` into `scripts/shared.wire.ts`; **stop** importing `../packages/runtime/src/fs.adapter.js` and `../packages/protocol/src/index.js` directly.
- **Upgrade real DRY/semantic gates:**
  - `clones.core.ts`: scan `*.types.ts`, same-file pairs, AND 1–2 statement wrappers (lower floor from 3 stmts / 25 tokens); delete `.jscpd.json` if redundant (or wire `jscpd` directly into `gate.wire.ts`).
  - `schema-ssot.core.ts`: check **unexported + same-file** types, **`>= 2` properties**, `Pick`/`Omit`/`&`/`extends`, property **types**, and `Entry|ServerEntry|Input|Options|Spec|Config` suffixes.
  - `owners.core.ts`: purge dead regexes (`verifyBundleSig`, `assertClosedSigKeys`, `parseManifestFile`, `bundleTrustAnchor`) and empty `REQUIRED_EDGES`; inspect top-level non-exported functions too; lock single owners for `decodeStruct`, `toErrorPayload`, `resolvePartition`, `parseKeysetCursor`, `classifySchemaField`, `decodeSchemaMetaMapCore`, `findVaultLeak`, `createSemaphore`, `makePhasedBuilder`.
  - `law-checks.core.ts`: catch *any* `FunctionDeclaration` or `VariableDeclaration` wrapping `createCapcliError` regardless of identifier name; replace filename regex `ENGINE_FORBIDDEN_IMPORT_RE` with semantic import checks; complete `TABLE_OWNER_WIRE` with **every** SQLite-using wire file (`signal-store`, `signal-admit`, `signal-claim`, `outbox`, `sync-rows`, `sync-db`).
  - `docs-check.wire.ts`: fail on demo code headings with no backing file (no silent skip); verify `owners.core.ts` patterns match at least one live symbol (zero dead rules).
  - `package-graph.wire.ts`: regenerate once in CI/Wave 3; gate `--check` in CI only (don't fail local WIP 1-line edits).

### Agent I — `docs/`
**Write scope:** `docs/**`.
- Fix **every** documented contradiction:
  1. Windows ACLs (`project-structure.md` §5.2 & `architecture.md` Threat Model) → match **D2**.
  2. Casing law (`project-structure.md` §5) → match **D1**.
  3. JS zeroization (`architecture.md` §2.4) → delete `"zeroize buffers"` from bullet 1; keep the honest single statement.
  4. `prepack` contract (`architecture.md` §0) → exit `1` when script missing (match **D4**).
  5. `capcli-k` egress (`architecture.md` §0) → explicitly carve out S3 `WalMirror` over pinned HTTPS+SigV4.
  6. Governance cutover seam (`architecture.md` §0 & `project-structure.md` §5.7) → match **D3**.
  7. `cli` deps (`architecture.md` §0) → add `@capcli/wire`; remove stale `__svc surface` from `project-structure.md` §5.10; confirm single flat `dispatch.wire.ts` router.
  8. Gate rules (`project-structure.md` §3–§4) → replace obsolete vanity rules with the real semantic DRY gates from Wave 2.
- Sync `docs/capcli.demo.md` (`stripe_terminal_reply` vs `stripe_refunded`, `cancel_intent`, `refunded`, `fraud_flagged` in `registry.json` & `contracts.d.ts` excerpts).
- Re-verify `docs/extension/capcli-ext-fs.md` matches live RPC verb names/shapes and `docs/capcli.landing-copy.md` keeps unshipped launch gates flagged.
- Regenerate `docs/package-graph.md` via `bun run scripts/gate/package-graph.wire.ts`.

---

## 5. Wave 3 — Final Integration & Proof (Serial, 1 Agent)

Run in strict order — **fail stops the merge**:
1. `bun run lint`
2. `bun run typecheck`
3. `bun run gate --strict` (zero skipped rules, zero shadowed errors)
4. `bun test` (aggregate coverage **≥ 90%**, zero tmpdir/cwd/env leaks)
5. `bun run build && bun run verify:pack`
6. `bun run compile` + double-build SHA-256 reproducibility + `< 160 MiB` + minimal-`PATH` smoke (`init --seed`, `verify`, `status`)
7. **Snapshot byte-diffs vs `/tmp/capcli-baseline/`:**
   - All 12 `capcli help [<verb>]` outputs identical.
   - `registry.json` & `contracts.d.ts` identical (modulo **D1** if `snake_case` chosen).
   - `capcli-ext-fs` seams (`bundle.schema`, `log.snapshot`, `log.tail`, `emit --wait` `commit_seq` + `state_epoch`) identical.
8. **Final scorecard:** compare `docs/package-graph.md` against baseline (`413 files / 58,635 LOC`). Merge only if zero regressions and net LOC drops materially across `protocol`, `engine`, `governance`, `surface`, and `client`.