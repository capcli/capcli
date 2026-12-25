# Capcli Day-1 Canonical Rebuild (8 Parallel Agents)

**Mission:** Rebuild the monorepo into a Day-1 canonical codebase. **Zero backward compatibility. Zero aliasing. Zero deprecated shims. Zero re-export wrappers. Zero concern leaks.**

---

## 0. Hard Laws (Every Agent — Violation = Reject)

### 0.1 File-Role Law (Enforced AST + Review)
Every source file matches **exactly one** suffix: `*.types.ts | *.core.ts | *.adapter.ts | *.repo.ts | *.wire.ts` (plus minimal package `index.ts` re-exporting public API only).

| Role | Allowed Local Imports | Allowed External / Builtins | Forbidden |
|---|---|---|---|
| `*.types.ts` | `*.types.ts` | type-only imports | runtime values, functions, classes, `any`, `object`, `never` hacks |
| `*.core.ts` | `*.types.ts`, `*.core.ts` | none (pure TS) | I/O, `node:*`, `bun:*`, `Date`, `Math.random`, `process`, `fetch`, `console`, throwing on caller flags without domain type, mutating input params |
| `*.adapter.ts` | `*.types.ts` | `node:*`/`bun:*` (**ONLY inside `packages/runtime/src/*.adapter.ts`**) | `*.core.ts`, `*.repo.ts`, `*.wire.ts`, sibling `*.adapter.ts`, env policy, auth policy, JSON schema/business decoding, formatting |
| `*.repo.ts` | `*.types.ts`, `*.core.ts` | `@capcli/runtime` (`SqliteSession` only) | `bun:sqlite` directly, `nowMs()`, `stderrLog`, secret redaction, presentation DTOs, registry parsing, cross-table governance logic |
| `*.wire.ts` | `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.repo.ts` | `@capcli/*` deps per DAG | raw `node:*`/`bun:*`, duplicating `*.core.ts` logic, implicit `nowMs()`/`createVaultCacheCore()` defaults |

- **No `*.core.ts` -> `*.adapter.ts`/`*.repo.ts`/`*.wire.ts`.**
- **No `*.adapter.ts` -> `*.core.ts`/`*.adapter.ts`/`*.repo.ts`/`*.wire.ts`.** (If composition is needed, promote the orchestrator to `*.wire.ts`.)
- **Package DAG (strict, acyclic):**
  `protocol` -> `runtime` -> `sdk` -> `engine` -> `governance` -> `surface` -> `client` -> `cli`
  *(Delete `packages/contracts`; fold its 5 augmentation interfaces into `@capcli/sdk`.)*
- **Single IO Owner:** **Only `packages/runtime/src/*.adapter.ts`** may import `node:*` or `bun:*` (`bun:sqlite`, `node:crypto`, `node:fs`, `node:http`, `node:https`, `node:dns/promises`, `node:zlib`, `node:os`, `node:path`, `node:url`, `node:net`, `node:module`). Zero raw builtin re-exports from `runtime`.

### 0.2 Day-1 Hygiene Law
- **Zero aliases / shims / compat exports / unused wrappers.** Rename cleanly everywhere; delete superseded files outright.
- **Zero `unknown`-bans / zero reflection smuggling.** Allow `unknown` anywhere with explicit narrowing. Delete `applyWithArg`, `ownPropValue`, `createWithDescriptors`, `(x: never) =>`, `JcsValue | object`, `sync?: object`, `isResourceSpecValue(o: object)`.
- **Zero inline literal unions** when a named type exists (`RuntimeEnv`, `Principal`, `CellMode`, `Taint`, `SecretLeakConfidence`, `DiagnosticCode`).
- **One casing law:** `snake_case` for persisted DB rows, JCS wire payloads, manifests, registry JSON. `camelCase` for TS function params, runtime contexts, plans, builders. **Never mix inside one interface.**
- **One error law:** Domain errors always typed as `CapcliDomainError` (never widened to `Error`). Catch handlers take `err: unknown` (never assume `Error`).
- **One clock law:** Only top-level `*.wire.ts` entrypoints call `nowMs()`. All inner `*.wire.ts` / `*.repo.ts` require explicit `nowMs: number` (never `nowMs = 0`, never `atMs = nowMs()`).
- **One `tsconfig.base.json`:** All 8 packages extend it with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`, `isolatedModules`, `isolatedDeclarations`, `allowUnreachableCode: false`, `allowUnusedLabels: false`, `declaration: true`. (`sdk` adds `tsconfig.worker.json` with `types: []`.)
- **Cohesion > line counts.** Do NOT split cohesive modules into 1-function shards or invent `*Input` bags solely to chase arbitrary LOC/param caps. Brief JSDoc comments explaining *why* an invariant exists are allowed and expected.

---

## 1. Frozen Day-1 Canonical ABI (Code Against This Contract — Zero Drift)

### 1.1 Package Set (8 Packages)
1. `@capcli/protocol` (0 deps, `types: []`) — pure wire/domain types, JCS, schema, IDs, paths, SQL scanner, URL/SSRF, HTTP/1.1 codec, diagnostic table, declarative command/flag contracts, generic RPC envelope codec. **Zero `@dyffr` identifiers.**
2. `@capcli/runtime` (`@capcli/protocol`) — sole owner of `node:*` / `bun:*` capabilities.
3. `@capcli/sdk` (`@capcli/protocol`) — cell/resource/scenario DSL, typed worker runner, **owns module-augmentation interfaces (`CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`)**.
4. `@capcli/engine` (`@capcli/protocol`, `@capcli/runtime`) — dispatch, admission, turn execution, IO outbox, mirror, vault, S3, webhooks, neutral SQLite repos. **Zero governance tables, zero verify semaphores, zero surface DTOs, zero Prometheus strings.**
5. `@capcli/governance` (`@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `typescript`) — AST purity/rights, SQL view prover, bundler, verify pipeline, `pending_applies` repo, verify concurrency gate, bundle trust/signing, OpenAPI codegen, cutover/apply.
6. `@capcli/surface` (`@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk`, `@dyffr/{codec,contracts,merkle,viewsig}`) — daemon, RPC server, sync engine integration, projections, Prometheus text renderer, local verb dispatch.
7. `@capcli/client` (`@capcli/protocol`, `@capcli/runtime`, `@dyffr/contracts`) — single argv/shell parser, single RPC transport codec, RPC Unix/HTTP clients, MCP stdio/HTTP servers, terminal formatters, output delivery.
8. `@capcli/cli` (`@capcli/protocol`, `@capcli/runtime`, `@capcli/client`, `@capcli/surface`) — thin `capcli` + `capcli-remote` binaries.

### 1.2 Frozen Cross-Package Contracts
- **`DiagnosticCode` (`protocol/src/wire.types.ts`):** Existing 42 codes **plus `E_SANDBOX_UNAVAILABLE`** (43 total).
  - `E_SCOPE_DENIED` -> **`ExitCode = 1`** (authz denial). Reserve `ExitCode = 4` strictly for OCC/ViewSig/CAS conflicts (`E_STALE_FENCE`, `E_CAS_DRIFT`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`).
- **Crypto / IDs (`protocol/src/turn-id.core.ts`):**
  - `deriveTurnUuid(permitId: string, signalId: string, opSeq: number, hmacSha256Hex: HmacFn): string` (real **HMAC-SHA256**, never plain `HashFn`).
  - `deriveIoIdempotencyKey(permitId: string, invocationUuid: string, hmacSha256Hex: HmacFn): string`.
- **TLS / HTTP (`protocol/src/http.types.ts`):**
  - `TlsOptions { readonly cert: string; readonly key: string; readonly ca?: string | undefined; readonly requestCert?: boolean | undefined }` (replaces all 7 `{ cert, key, ca }` copies).
  - `TlsLabels { readonly cert: string; readonly key: string; readonly ca: string }`.
  - `UrlParts` / `UrlLike` (complete interface; **never** shadow global `URL`).
- **Wire Errors & Transport (`protocol/src/wire.types.ts`, `protocol/src/transport-codec.core.ts`):**
  - `TransportErrorPayload`: `{ readonly code: DiagnosticCode | (string & {}); readonly retryable: boolean; readonly retry_after_ms?: number | undefined; readonly trace_id: string; readonly hint?: string | undefined; readonly expected?: string | undefined; readonly actual?: string | undefined; readonly op_id?: string | undefined }`.
  - Encoder **and** decoder agree: `hint` is **optional** on both sides.
  - Both `encodeTransportResult` and `decodeTransportResult` live in `protocol/src/transport-codec.core.ts` (generic, zero `@dyffr`).
- **Discriminated Unions (replace flat optional bags):**
  - `WaitOutcome` discriminated on `status`.
  - `IoExecutionResult` discriminated on `status` (`"done" | "retry" | "ambiguous" | "failed"`).
  - `BundleTrustPolicy`: `{ readonly mode: "pinned"; readonly publicKey: string } | { readonly mode: "local_key"; readonly keyPath: string } | { readonly mode: "allow_unsigned"; readonly env: "dev" | "sim"; readonly context: "apply" | "hydrate" }`.
  - `EngineStore`: explicit interface `{ readonly dbPath: string; readonly caches: EngineCaches; readonly session: SqlitePair; readonly close: () => void }` (zero `WeakMap` nominal identity, zero lazy uninitialized handle exposed as open!).
  - `OpenEngineStoreInput`: `{ readonly dbPath: string; readonly mustExist?: boolean | undefined; readonly policy: StoreBootPolicy }` (forces env + manifest + config sync invariants at open time!).
  - `ParsedCommand`: discriminated union on `verb` (replaces 59-field `VerbCommandOptions`).
  - `SurfaceContext`: `{ readonly mode: "local"; ... } | { readonly mode: "remote"; ... }`.
  - `VerbResult`: `{ readonly ok: true; ... } | { readonly ok: false; ... }`.
  - `TableSrc` (in `governance/sql-ast.types.ts`): `{ readonly kind: "table"; ... } | { readonly kind: "subquery"; readonly sub: ProvenSelect; ... }`.
- **Canonical Row Schemas (`protocol/src/engine.types.ts`):**
  - `SignalRecord`: **18 fields** (explicitly includes `partition_key: string | null`).
  - `RuntimeMetaRow`: **8 fields** (explicitly includes `heartbeat_ts: number`).
  - `SystemLimits`: remove phantom `max_journal_bytes`; keep `max_journal_hot_days`.
- **Peer Credentials (`runtime/src/socket.adapter.ts`):**
  - `RuntimeSocket.peerUid(): number | null` (kernel `SO_PEERCRED` on Linux / `getpeereid` on macOS; returns `null` when unavailable—server MUST NOT trust client-supplied `hostUid` over `unix://`).
- **Atomic Private Files (`runtime/src/fs.adapter.ts`):**
  - `writeAtomicBytes(filePath: string, bytes: Uint8Array, opts: { readonly mode: number; readonly dirMode?: number | undefined }): void` (creates temp file with `mode` **at `open()` time** before writing bytes—zero `write` + `chmod` TOCTOU!).

---

## 2. Parallel Execution Protocol

- **Exclusive write locks** in §3 have **0 overlapping paths**.
- **Wave 1 (Fast ABI Lock):** `A1` executes and lands `tsconfig.base.json` + `packages/protocol` (and deletes `packages/contracts`). `A2` runs concurrently against §1.2.
- **Wave 2 (Full Fan-Out):** `A3`, `A4`, `A5`, `A6`, `A7`, `A8` run in parallel (strictly disjoint directories).
- **Wave 3 (Single Integration Gate):** `A8` runs `bun run typecheck && bun run gate && bun run test` across all 8 packages; bounces only signature mismatches to the owning agent.

---

## 3. Agent Workorders (Disjoint Ownership)

### A1 — Foundation ABI (`tsconfig.base.json`, `packages/protocol/**`, DELETE `packages/contracts/**`)
**Write Set:** `tsconfig.base.json` (NEW), `packages/protocol/**`, DELETE `packages/contracts/**`.
1. Create `tsconfig.base.json` with all strict flags from §0.2; migrate `packages/protocol/tsconfig.json`.
2. **Delete `packages/contracts/`** completely (interfaces move to A3 `packages/sdk/src/contracts.types.ts`).
3. **Delete `reflect.core.ts`** (`applyWithArg`, `ownPropValue`, `createWithDescriptors`).
4. **Split `primitives.core.ts`** into `object.core.ts`, `ids.core.ts` (include `assertVaultRef`, `isVaultRef`, `isEndpointRef`, `assertEntityId`, `assertFieldPath`, `assertSha256Hex`, `assertBundleSha64`, `assertSnapshotId`, `assertSafeId`), `path.core.ts` (`assertSafeRelativePath`, `relativePathEscapes`, `confinedTarget`), `suggest.core.ts` (`editDistance`, `didYouMean`, `suggestionSuffix`).
5. **Purge shell/CLI-parser files** from `protocol` (A7 owns replacements): DELETE `argv-parse.core.ts`, `shell-fold.core.ts`, `shell-invocation.core.ts`, `init-args.core.ts`, `verb-args.core.ts`, `verb-subcommands.core.ts`, `help.core.ts`, `frame.core.ts`.
6. **Keep pure shared command contract** consolidated into `command-contract.core.ts` (verbs, flag specs, flag value validation, `validateTransportArgs`, `sync-args`, `transport-commands`, `assertCombos`, `assertSubcommandFlagRules`), `session-policy.core.ts`, `token-cage.core.ts`.
7. **Purge all `@dyffr` references** from `protocol/src/transport-error.core.ts` (`DyffrErrorShape`, `dyffrErrorShapeOf`, `mapDyffrFailure`, `isViewSig`, `mapViewSigCode`). Move `encodeTransportResult` + `decodeTransportResult` + `buildWireEnvelopeCore` + `decodeResultFrameCore` + `bindBearerToFrame` + `toRpcErrorLine` into **one** `transport-codec.core.ts`. Keep pure error classification/formatting in `errors.core.ts`.
8. **Break `url.core.ts` inversion:** inline pure mirror URI validation (drop imports of `findCliFlagSpec`/`validateCliFlagValueCore`). Fix `url.types.ts` to stop shadowing global `URL`.
9. **Unify decoders** in `decode.core.ts`: one throwing `CapcliDomainError` family (`req*` / `opt*` / `assertClosedKeys` / `assertJcsObject` / `reqSql*`). Delete duplicate `DecodeFail`-callback family, `sql-row.core.ts`, and duplicate JSON string scanner (`jcs.core.ts` reuses `decode.core.ts`).
10. **Fix `isValidJcsValueCore`** to accept `unknown` with internal `WeakSet` (never default mutable param).
11. **Enforce §1.2 ABI:** add `E_SANDBOX_UNAVAILABLE`; lock `E_SCOPE_DENIED` exit `1`; switch `deriveTurnUuid` + new `deriveIoIdempotencyKey` to `HmacFn`; unify `TlsOptions`/`TlsLabels`; convert `WaitOutcome`, `IoExecutionResult` to discriminated unions; fix `TransportErrorPayload` (`code`, optional `hint`); verify `SignalRecord` (18 fields) & `RuntimeMetaRow` (8 fields) & `SystemLimits`; drop presentation DTOs from engine-consumed modules (isolate CLI view DTOs in `cli-view.types.ts` imported only by `surface`/`client`).
12. **Do not leak `*.core.ts` <-> `*.types.ts`:** every type-only file stays 0 runtime; check `enums.core.ts` & `diagnostics.core.ts` & `limits.core.ts`.
**Exit Check:** `packages/protocol` compiles under `tsconfig.base.json`, 0 deps, 0 `@dyffr` strings, 0 `reflect`/`never`/`object` hacks, `packages/contracts` deleted.

---

### A2 — Sole IO Seam (`packages/runtime/**`)
**Write Set:** `packages/runtime/**`.
1. Migrate `tsconfig.json` to extend `../tsconfig.base.json` (closes missing `noImplicitReturns`, `allowUnreachableCode`, `allowUnusedLabels`).
2. **Stop re-exporting raw Node builtins** (`lstatSync`, `chmodSync`, `existsSync`, `createCipheriv`, `createDecipheriv`, `createHash`, `randomBytes`, `constants`, etc.). Expose cohesive capability APIs only.
3. **Eliminate all `adapter -> adapter` imports** inside `runtime`! Either flatten cohesive adapters or promote multi-adapter orchestrators to `*.wire.ts`:
   - `fs.adapter.ts`: atomic write with **mandatory `open(..., mode)`** (no post-write `chmod` TOCTOU!), confined read/write/client write, `walkDir` (replaces 3 repo walkers), `ensureDir`, `removeTree`, `rename`, `stat`, `readFileSize`, `readFreeDiskPct`, `assertPrivateKeyFileMode`, `mkdtemp`, `cpTree`.
   - `crypto.adapter.ts`: `sha256Hex`, `sha256Bytes`, `hmacSha256Hex`, `hmacSha256Bytes`, `aes256GcmEncrypt`, `aes256GcmDecrypt`, `randomBytes`, `encodeBase64`, `decodeBase64`, `decodeHex`, `timingSafeTokenEq`, `timingSafeEqBytes`, Ed25519 sign/verify/keygen/derive/normalize, `classifyBearerAuth`.
   - `compress.adapter.ts`: `zstdCompressBytes`, `zstdDecompressBytes` (sole owner of `node:zlib` / `Bun.zstd*`).
   - `sqlite.adapter.ts`: sole owner of `bun:sqlite` (`openSqliteDatabase`, `openSqlitePair`, `SqliteSession`, `SqlitePragmas`, `mapSqliteError`, `hasSqliteMagic`, `assertSqliteFileShape`, `assertSqliteQuickCheck`, `vacuumSqliteInto`, `quarantineCorruptDbFiles`, `withSqliteRebuildLock`, `readPragma`).
   - `http-client.adapter.ts` (**NEW**, absorbed from `engine/http-egress.adapter.ts`): DNS lookup + IP-pinned HTTP/HTTPS request (`node:dns/promises`, `node:http`, `node:https`).
   - `http-server.adapter.ts` + `http-server.wire.ts`: sole HTTP/TLS policy server using `protocol` `TlsOptions`/`TlsLabels`.
   - `socket.adapter.ts`: Unix/TCP socket client/listener/probe + **real `peerUid(): number | null`** (`SO_PEERCRED` on Linux, `getpeereid` on macOS). Return `null` honestly where unsupported; never spoof.
   - `sandbox.adapter.ts` (**NEW**, absorbed from `engine/isolation.adapter.ts`): `detectStoreIsolation`, `probeWorkerSandbox`, `prepareWorkerSpawn` (`bwrap`/`sandbox-exec`/`prlimit`), emitting `DiagCode.E_SANDBOX_UNAVAILABLE`.
   - `path.adapter.ts` (**NEW**): `join`, `dirname`, `relative`, `resolve`, `normPosix`, `joinPosix`, `dirOfPath`, `relativePosix`, `isPathInsideDir`, `relativizeWorkspacePath`, `resolveWorkspaceDir`.
   - `module-loader.adapter.ts` (**NEW**): `resolveEntryPath`, `resolvePkgRoot`, `fileUrlToPath` (sole owner of `node:module`/`node:url`).
   - `process.adapter.ts` + `env.adapter.ts` + `stream.adapter.ts` + `terminal.adapter.ts`: clock, traceId, env, uid, timers, shutdown hooks, stderr JSON logs, capped streams, `stringWidth`.
   - `tls.adapter.ts`, `manifest-anchor.wire.ts`, `archive.wire.ts`, `blob-source.wire.ts`, `worktree.wire.ts` — fix `archive.wire.ts` to use `crypto.adapter.ts` `encodeBase64`+`decodeBase64` (never mix `encodeBase64Pure`!).
**Exit Check:** All `node:*`/`bun:*` live strictly in `runtime/src/*.adapter.ts`; zero `adapter -> adapter` or `adapter -> core` imports; zero raw builtin leaks.

---

### A3 — Pure Guest DSL & App Contracts (`packages/sdk/**`)
**Write Set:** `packages/sdk/**`.
1. Extend `tsconfig.base.json` in `tsconfig.json`; **add `tsconfig.worker.json` with `types: []`** and verify the worker bundle compiles with zero Bun globals.
2. **Create `src/contracts.types.ts`** absorbing the 5 augmentation interfaces (`CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`) from deleted `packages/contracts`.
3. **Eliminate all `never`/`object`/reflection hacks:** delete `HandlerFnT = (input: never) => ...`, `UpcastFn = (input: never) => ...`, `PropVal`, `PrefetchSlotEntry<never, never>`, `MessageUpcastBuilder<never>`, `isStateCfgBrand` / `createWithDescriptors`. Narrow from `unknown` using `@capcli/protocol` `decode.core.ts`.
4. **Replace `prefetch-probe.core.ts` sentinel proxy magic** with explicit typed prefetch binding descriptors (`bind.payload("path")`, `bind.state("path")`, `bind.const(val)`).
5. **Fix `CellBuilder.subscribes`:** enforce `partitionKeySatisfied` parity with `messages` for partitioned cells.
6. **Delete duplicate `assertVaultRef`** (use `@capcli/protocol` `ids.core.ts`) and collapse trivial `fail.core.ts` / pass-through `dsl.wire.ts` fluff.
7. **Pass `HmacFn`** (`hmacSha256HexPure` or injected HMAC) into `deriveTurnUuid`.
8. Align casing cleanly (`snake_case` manifests/effects, `camelCase` builder API—single normalization boundary in `cell-normalize.core.ts`).
**Exit Check:** Both `tsconfig.json` and `tsconfig.worker.json` compile cleanly; zero `never`/`object`/`createWithDescriptors` smuggling; zero proxy probing.

---

### A4 — Pure Engine Runtime & Repos (`packages/engine/**`)
**Write Set:** `packages/engine/**`.
1. Extend `tsconfig.base.json` (adds missing `isolatedModules: true`).
2. **Delete moved files:** `http-egress.adapter.ts` (-> A2), `isolation.adapter.ts` (-> A2), `sqlite-applies.wire.ts` (-> A5).
3. **Zero direct `bun:sqlite`, `node:*` imports** across all of `engine` (route 100% through `@capcli/runtime`: `sqlite.adapter`, `http-client.adapter`, `compress.adapter`, `sandbox.adapter`, `path.adapter`, `fs.adapter`, `crypto.adapter`).
4. **Remove all `governance` / `surface` / presentation leaks:**
   - Remove `verifyActive` / `acquireVerifySlot` from `sqlite-pool.adapter.ts` (-> A5).
   - Remove `renderPrometheusMetrics` formatting, `AWAITING_APPROVAL_STATUS`, `AttentionSnapshot`, `LiveCellSummary` from `sqlite-metrics.wire.ts` (return pure numeric `EngineMetricsSnapshot` / `CellCountRecord`!).
   - Remove `InspectCorrSignal` (`sqlite-signals.wire.ts`) and `ObservedTransition` (`sqlite-journal.wire.ts`) — return neutral engine records (`CorrSignalRecord`, `TransitionCountRecord`).
   - Remove `rankApprovalGateMessage` UX heuristic from `permit.core.ts` (return matching candidate facts; `surface` ranks).
   - Strip signing/key-file orchestration out of `bundle-manifest.core.ts` (-> A5 `bundle-trust.wire.ts`), leaving pure manifest build/compare cores only.
5. **Kill `WeakMap` `EngineStoreHandle` and unguarded boot:**
   - Expose explicit `EngineStore` (`{ dbPath, caches, session, close }`), no module-global `WeakMap`, no `lazyEngineDbHandleAdapter` pretending to be open.
   - `openEngineStore(input: OpenEngineStoreInput)` **enforces** `assertEnvMatch`, `assertRuntimeEnvConfig`, `assertWorkspaceSystemManifest`, `syncInstanceConfigForStore` atomically on open—impossible for callers to forget!
   - **Single registry cache** (`EngineRegistry` only; delete dual `parseRegistryJson` + `parseEngineRegistryCore` / duplicate cache slot!).
   - **Require explicit `VaultCache`** (delete `cache = createVaultCacheCore()` default in `vault.wire.ts`).
   - **Fix `vault-files.adapter.ts` TOCTOU** -> `runtime.writeAtomicBytes(..., { mode: 0o600 })`.
   - **Add `onCommit` / in-flight turn listeners** to replace `sleepMs` polling in `wait.wire.ts` (and unblock A5 `drainLeasedTurns`).
6. **Consolidate repos (`*.repo.ts`) & kill `*.wire.ts` DB misnomers:**
   - Collapse 14 `sqlite-*.wire.ts` + `sqlite-query.core.ts` + `sqlite-row.core.ts` into cohesive repos: `store-meta.repo.ts`, `cell.repo.ts`, `permit.repo.ts`, `signal.repo.ts`, `journal.repo.ts`, `outbox.repo.ts`, `blob.repo.ts`, `view.repo.ts`, `cutover.repo.ts`.
   - Extract `redactSecrets` / `revokePermitRow` / `partition` / `registry` orchestration out of `signal.repo.ts` into `signal-lifecycle.wire.ts`!
   - Move `unlinkStaleWalSidecars` out of backup repo into `backup-snapshot.wire.ts`.
   - Merge `vault-internal.wire.ts` into `vault.wire.ts`.
   - Delete no-op aliases `BlobSqlRow`, `BundleSqlRow` and `PendingApplySqlRow` in `store.types.ts`.
7. **Fix `dispatch-admit.core.ts` gravity well:** extract `ioResResolverOf`, `computeWorkerBatchSizeCore`, `computeLeaseExpiryCore`, `buildFenceViewDefCore` into `dispatch-shared.core.ts`.
8. **Fix security, crypto & purity defects:**
   - `deriveTurnUuid` + `io_outbox.idempotency_key` use **`HmacFn`** (`hmacSha256Hex`).
   - **Require explicit `nowMs: number`** on `insertDeniedJournal` (kill `= 0`!), `reclaimExpiredLeases`, `reclaimDeadEpochLeases`, `replayDlqSignal`, `dispatch`, `io`, `permit` (kill `= nowMs()` defaults!).
   - Inject S3 creds through `S3AdapterDeps` (kill hidden env read in `s3.adapter.ts`).
   - Eliminate all `adapter -> core` imports (`http-egress`, `s3`, `sqlite-pool`).
   - Reuse `protocol/schema-traverse.core.ts` across `secret-leak.core.ts` + `pii-synth.core.ts`; drop JS zeroization claims.
   - Replace inline literal unions (`worker.adapter.ts`, `runtime.adapter.ts`, `dispatch-exec.wire.ts`, `sqlite-cells.wire.ts`, `store-bundle.wire.ts`), inline `limits`, inline `workerOpts` with `RuntimeEnv`, `CellMode`, `SecretLeakConfidence`, `WorkerRunOptions`, `Pick<SystemLimits, ...>`.
   - Delete `msgNameOfTarget`, `targetCellIdOf` (use `protocol` `messageOfTarget`).
   - Enforce `snake_case` rows vs `camelCase` plans in `driver.types.ts`.
   - Fail loudly (`UnimplementedError`) if `topology_mode === "sharded"` at store boot (kill silent standalone fallback).
   - Emit `DiagCode.E_SANDBOX_UNAVAILABLE` on required sandbox failure.
**Exit Check:** Zero `node:*`/`bun:sqlite`, zero governance/surface imports, zero `WeakMap`, zero `nowMs = 0`/`= nowMs()`, zero `adapter -> core`, zero mixed-case interfaces.

---

### A5 — Governance, Cutover & Provers (`packages/governance/**`)
**Write Set:** `packages/governance/**`.
1. Extend `tsconfig.base.json`.
2. **Zero direct `node:*` imports** across all of `governance` (route through `@capcli/runtime`: `fs.adapter`, `path.adapter`, `module-loader.adapter`, `sandbox.adapter`, `manifest-anchor.wire`).
3. **Own `pending_applies` (`pending-apply.repo.ts`)** moved from `engine/sqlite-applies.wire.ts`:
   - **NEVER calls `bumpWriteSeq`!**
   - Enforces closed transition map (`pending -> approved | rejected | expired`).
4. **Own `verify` concurrency gate (`verify-gate.wire.ts`)** moved from `engine/sqlite-pool.adapter.ts` (explicit limiter object, never attached to SQLite pool).
5. **Own `bundle-trust.wire.ts`** using closed `BundleTrustPolicy` union + atomic `mode: 0o600` key write via `runtime.writeAtomicBytes`.
6. **Fix `apply.wire.ts` cutover ordering:** call `assertBundleVaultSecretsResolvable` **strictly before** atomic cutover commit! Replace `sleepMs` polling in `drainLeasedTurns` with engine in-flight turn waiter.
7. **Move `commitStagedBundleCutover` out of `scenario-store.wire.ts`** into `cutover.wire.ts`.
8. **Consolidate micro-shards & kill leaks:**
   - Collapse 11 `sql-*.ts` files into 4 cohesive modules (`sql-ast.types.ts`, `sql-parse.core.ts` reusing `protocol` `sql-scan`, `sql-check.core.ts`, `sql-proof.core.ts`). Convert `TableSrc` to discriminated union.
   - `verify-compile.wire.ts`: call `runtime` `verifyAnchoredDirectory` **once** (delete redundant `parseManifestAnchorCore` + `assertManifestHashesCore`).
   - Split `diff.core.ts` pure diffing from `apply-gate.core.ts` policy.
   - `bundler.adapter.ts` & `staging.adapter.ts`: eliminate `adapter -> core` imports; move `parseLoadResult` to `bundler.core.ts`; delete `relativePosix` / `relativeToStaging` (use `runtime/path.adapter.ts`).
   - `bundle-fs.adapter.ts`: stop importing `parseRegistryJson` from `@capcli/engine` (dumb bytes only!).
   - `loaded-cells.core.ts`: replace `isResourceSpecValue(o: object)` with `unknown` + full decoder.
   - `bundle-views-reprove.core.ts`: drop `ownPropValue` + UTF-8 decoding (operate on typed decoded views).
   - `contracts-dts.core.ts`: emit augmentation for **`@capcli/sdk`** (not deleted `@capcli/contracts`).
   - Merge tiny `openapi.adapter.ts` + `openapi.wire.ts` cleanly.
   - Pass explicit `nowMs` everywhere (no implicit `nowMs()` in inner functions).
**Exit Check:** Zero `node:*`, zero `bumpWriteSeq`, zero `adapter -> core`, vault check strictly pre-commit, single manifest verify, `pending_applies` owned here.

---

### A6 — Control Plane, Daemon & Sync Integration (`packages/surface/**`)
**Write Set:** `packages/surface/**`.
1. Extend `tsconfig.base.json`.
2. **Zero direct `bun:sqlite`, `node:path`, `node:url`!** Route strictly through `@capcli/runtime`.
3. **Purge `dyffr*` naming leak from Capcli surface:** rename `dyffr.wire.ts` -> `transport.wire.ts`, `dyffr-dispatch.wire.ts` -> `transport-dispatch.wire.ts`, `dyffr-emit-sync.wire.ts` -> `emit-sync.wire.ts`, `dyffr-options.core.ts` -> `transport-options.core.ts`, `dyffr-receipt.core.ts` -> `receipt.core.ts`, `dyffr-sync.wire.ts` -> `query-sync.wire.ts`, `dyffr.types.ts` -> `transport.types.ts`.
4. **Isolate `@dyffr` edge:** create `sync-error.core.ts` owning `DyffrErrorShape`, `ViewSigError`, `mapViewSigCode` (delete inline duplicate in `runtime.adapter.ts`). Create `sync-key.wire.ts` owning `loadOrCreateHmacKey` (evict from `sync-db.adapter.ts`).
5. **Kill untyped god bags:**
   - Replace 59-field `VerbCommandOptions` with discriminated union `ParsedCommand` keyed by `verb`; delete redundant runtime shape validators compensated by the bag.
   - Split `SurfaceContext` into `LocalSurfaceContext | RemoteSurfaceContext`.
   - Convert `VerbResult` to discriminated union on `ok: true | false`.
   - Create `SyncSession` struct replacing the 8-field repeated bag in `sync-scope.wire.ts`, `sync-read.wire.ts`, `sync-emit.wire.ts`.
6. **Own ALL projection DTOs & observability formatting** (`InspectCorrSignal`, `ObservedTransition`, `LiveCellSummary`, `AttentionSnapshot`, `Caps*`, `DriftEntry`, `renderPrometheusMetrics`, approval-gate ranking). Adapt neutral `engine` records.
7. **Eliminate duplications & leaks:**
   - Single view-param validator (delete redundant checks in `query-sync.wire.ts` & `view-exec.wire.ts`; delegate to `engine/view.core.ts`).
   - Single bind-policy gate (delete `assertDaemonHttpBindPolicy` -> `assertRpcBindPolicy` wrappers; call `runtime/http-server.wire.ts` once).
   - Single drift engine (reuse `governance/diff-delta.core.ts`; delete `projectDrift` duplication).
   - Delete `assertKnownStatusSlice`, `assertKnownVerifySlice`, `assertKnownSlice` trivial wrappers.
   - Delete `cellMsgOf` (use `protocol` `messageOfTarget`); delete `SqlRecord` duplication; delete `DaemonTlsOptions` (use `protocol` `TlsOptions`); replace inline `principal` union in `surface-apply.wire.ts` with `Principal`.
   - Use `runtime/crypto.adapter.ts` `encodeBase64`/`sha256Hex` (zero mixing `encodeBase64Pure`/`sha256HexPure` with `decodeBase64`).
   - **Enforce kernel `peerUid()`** from `runtime/socket.adapter.ts` on `unix://` RPC connections (never trust client-supplied `hostUid` over RPC!).
   - Split `actions.wire.ts` into `emit.wire.ts`, `emit-dryrun.wire.ts`, `replay-dlq.wire.ts`; read active registry once per call (never re-parse per emit).
   - Fix `assets-integrity.adapter.ts` (`adapter -> core`) and `fs-bundle.adapter.ts` (`adapter -> engine/governance` — bytes only!).
   - Collapse 1-function micro-shards (`skill.wire.ts`, `daemon-discovery.adapter.ts`, `sync-cache-schema.core.ts`).
   - Drop duplicate `parseWithinDurationMsCore` (reuse single parser).
   - Call `A4` `openEngineStore({ policy })` and `A5` `pending-apply.repo` + `verify-gate`.
**Exit Check:** Zero `bun:sqlite`/`node:*`, zero `dyffr*` filenames, discriminated `ParsedCommand`/`SurfaceContext`/`VerbResult`, real `peerUid` wiring, zero `adapter -> core`.

---

### A7 — Single CLI Parser, Wire Client & MCP (`packages/client/**`)
**Write Set:** `packages/client/**`.
1. Extend `tsconfig.base.json`.
2. **Own ALL argv/shell parsing (replaces files evicted from `protocol`):** consolidate into cohesive `cli-parse.core.ts` (`argv-parse`, `shell-fold`, `shell-invocation`, `init-args`, `verb-args`, `verb-subcommands`), `cli-help.core.ts`, `output-delivery.wire.ts` (`frame` out-file helpers). Produce discriminated `ParsedCommand` matching `A6`.
3. **Delete the second CLI parser:** strip `parseCliArgs`, `coerceSchemaArg`, `consumeFlagToken`, `applyAxisFlag`, `readNextValue`, `parsePositiveInt`, `formatCell`, `truncate` from `cli-serve.wire.ts` (rename `serveDyffrCli` -> `serveTransportCli`); route through `cli-parse.core.ts` + `format-line.core.ts`.
4. **Use single `protocol/transport-codec.core.ts`:** delete split-brain encoding/decoding and half-`protocol`/half-`@dyffr/contracts` imports. Keep `@dyffr/contracts` adaptation isolated in one `dyffr-app.adapter.ts` edge file (if required); `CliFlagError` extends `CapcliDomainError` (not `DyffrDomainError`).
5. **Fix `rpc-blob.wire.ts` UI leak:** strip `formatControlResult`, `stringWidth`, and `writeRequestedOutFile`—return structured result; `control-emit.wire.ts` / `output-delivery.wire.ts` owns rendering and file writes.
6. **Delete `remote-loader.adapter.ts` bogus `createRequire`:** import `resolveWorkspaceDir` statically from `@capcli/runtime` (already in `package.json`!). Remove `node:module`.
7. **Deduplicate:**
   - Merge `upstreamRetryable` from `rpc-client.adapter.ts` + `rpc-http-client.adapter.ts` into `rpc-error.core.ts`.
   - Delete `causeErrCode` (use `protocol` `extractErrCode`).
   - Delete `wireStr` duplicate (single helper from `cli-parse.core.ts`).
   - Reuse `protocol` `TlsOptions` & extend `ServeMcpOptions extends McpHttpOptions`.
   - Reuse `runtime/tls.adapter.ts` & `runtime/http-server.wire.ts` policy check in `rpc-http-client.adapter.ts` and `mcp-http.wire.ts`.
   - Decouple `mcp-stdio.wire.ts` from `mcp-http.wire.ts` (route transport choice in `main-shell.wire.ts`).
   - Split `rpc-transport.wire.ts` into `rpc-client.wire.ts`, `rpc-arg-resolve.wire.ts`, `remote-app.wire.ts`.
   - Merge tiny `bin-meta.core.ts` into `cli-help.core.ts`; replace `bin-io.adapter.ts` raw globals with `@capcli/runtime` stdio helpers.
**Exit Check:** One CLI parser, one formatter, one transport codec, zero `node:module`, zero UI in blob wire, zero `DyffrDomainError` leakage.

---

### A8 — Binaries, Real Gate, License & Integration (`packages/cli/**`, `scripts/gate/**`, `docs/**`, root `package.json`, `LICENSE`)
**Write Set:** `packages/cli/**`, `scripts/gate/**`, `docs/**`, `package.json`, `LICENSE`.
1. Migrate `packages/cli/tsconfig.json` to extend `../tsconfig.base.json`.
2. **Thin `packages/cli/src/`:** `bin.wire.ts`, `remote-bin.wire.ts`, `channel.wire.ts`, `argv.adapter.ts`. Delete `channel-loader.adapter.ts` `createRequire` hack (`node:module`). Verify `package.json` `bin` points cleanly to `./dist/bin.wire.js` and `./dist/remote-bin.wire.js`.
3. **Deduplicate** shared dispatch boilerplate between `channel.wire.ts` and `A7` `remote-main.wire.ts`.
4. **Add `LICENSE` + `"license"`** field across root and all 8 public packages. Remove `packages/contracts` workspace reference.
5. **Rewrite `scripts/gate/` to enforce real invariants (replace broken syntactic gates):**
   - Block `node:*` / `bun:*` outside `packages/runtime/src/*.adapter.ts`.
   - Block `bun:sqlite` outside `packages/runtime/src/sqlite.adapter.ts`.
   - Enforce §0.1 import matrix (`types`, `core`, `adapter`, `repo`, `wire`), **including banning `adapter -> core` and `adapter -> adapter`**.
   - Block `applyWithArg`, `ownPropValue`, `createWithDescriptors`, `(x: never) =>`, `JcsValue | object`, `as any`, `nowMs = 0`, `= nowMs()` inside inner `*.wire.ts`/`*.repo.ts`, and `bumpWriteSeq` inside `packages/governance/**`.
   - Block `@dyffr` identifiers inside `protocol`, `runtime`, `sdk`, `engine`, `governance`.
   - **Delete** counterproductive rules: `≤500` LOC / `≤5` param caps, `0`-comment ban, `unknown` ban, `isBoundaryValidatorFile` filename heuristic, `index -> core` wrapper requirement.
6. **Replace stale manual docs:**
   - Generate `docs/package-graph.md` from actual `package.json` + AST (packages, deps, `DiagnosticCode` table, file counts—zero hand-typed counts).
   - Evict Escrow-specific rules from platform `architecture.md` into `examples/escrow.md`.
   - Reconcile `100 turns/s` cold-spawn SLO, remove JS string zeroization claim, document `topology_mode: "sharded"` honestly as unimplemented.
7. **Wave 3 Integration Verification (must ALL pass):**
   - `bun run typecheck` (all 8 packages + `sdk/tsconfig.worker.json`)
   - `bun run gate` (0 violations, 0 suppressions)
   - `bun run test` incl. explicit proofs:
     1. `pending_applies` insert/approve/reject does **not** increment `runtime_meta.write_seq`.
     2. `required` sandbox unavailable throws `E_SANDBOX_UNAVAILABLE`.
     3. `E_SCOPE_DENIED` exits `1`; `E_STALE_FENCE` / `E_CAS_DRIFT` exit `4`.
     4. `deriveTurnUuid` + `io_outbox.idempotency_key` match real RFC HMAC-SHA256 vectors.
     5. `vault.key` + `bundle-signing.key` created atomically at mode `0600` (no post-write `chmod`).
     6. `apply` fails unresolvable `VaultRef` **before** updating `active_bundle_sha`.
     7. `unix://` RPC ignores spoofed client `hostUid` and reads kernel `peerUid()`.
     8. Generated `contracts.d.ts` augments `@capcli/sdk` cleanly with zero `@capcli/contracts` references.
     9. `TransportErrorPayload` round-trips with and without `hint`.
     10. `grep -rn "dyffr" packages/{protocol,runtime,sdk,engine,governance}/src` returns 0 hits.
