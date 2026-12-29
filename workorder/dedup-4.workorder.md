
> **Directive:** Day-1 canonical state across `packages/` and `docs/`. **Zero** backward compatibility, **zero** aliases, **zero** shims, **zero** fallbacks, **zero** compat exports, **zero** layer/role leaks (`types` / `core` / `adapter` / `wire`). Delete duplicates; never wrap them.

---

## 0. Global Laws (Non-Negotiable — Every Agent Fails Gate If Violated)

1. **No compat / no aliasing:** Never keep `export { newFn as oldFn }`, `type Old = New`, `ReturnType<typeof ...>` public type aliases, `prevalidated` flags, or deprecated fallback branches. Update all callers directly.
2. **Strict role purity:**
   - `index.ts`: pure `export { ... }` barrel only; zero `export *`, zero aliases.
   - `*.types.ts`: closed `type`/`interface` declarations only; zero runtime, zero `export ... from`, zero pass-through aliases.
   - `*.core.ts`: 100% pure, synchronous, deterministic; zero `async`/I/O/SQL/`StoreSession`/callback execution/mutable closures/module state.
   - `*.adapter.ts`: thin OS/host capability leaf; local imports `*.types.ts` only; `node:*`/`bun:*` allowed **solely** in `packages/runtime/src/*.adapter.ts` (`bun:sqlite` solely in `sqlite.adapter.ts`).
   - `*.wire.ts`: orchestration/I/O composition; zero raw `node:*`/`bun:*`, zero module state, zero `nowMs()` in inner wire/table owners (pass `nowMs: number`).
3. **One casing law:** Wire, registry, IPC, DB, and cursor structs are **`snake_case` everywhere**. Never clone a `snake_case` schema into a `camelCase` shadow struct.
4. **Gate compliance:** Zero comments (only shebangs/directives), zero `any`, zero `as` casts (except `as const`), zero `!`, zero floating Promises, `isolatedDeclarations: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`.
5. **Disjoint ownership:** Never touch a file outside your assigned scope. If a missing contract blocks you, halt and escalate to Wave 0—never invent a local duplicate.

---

## 1. Execution DAG (Strict Wave Ordering)

```text
Wave 0 (Serial):   W0-PROTOCOL
                         │
Wave 1 (Parallel): W1-RUNTIME  │  W1-SDK  │  W1-WIRE
                         │
Wave 2 (Parallel): W2-ENGINE   │  W2-EXT-SDK  │  W2-IO-SERVER  │  W2-SQL-VIEW
                         │
Wave 3 (Serial):   W3-GOVERNANCE
                         │
Wave 4 (Parallel): W4-SURFACE  │  W4-CLIENT
                         │
Wave 5 (Parallel): W5-CLI      │  W5-GATES-BUILD  │  W5-DOCS
                         │
Wave 6 (Serial):   W6-FINAL-GATE (codegen + full CI proof)
```

---

## Wave 0 — Serial Contract Freeze

### `W0-PROTOCOL` | Scope: `packages/protocol/**`
**Mission:** Become the single zero-dependency, 100%-sync-pure SSOT. Kill all duplicate/forked decoders, mixed casing, god-files, and async leaks.

1. **Unify decoders (`src/decode.core.ts`):**
   - **Delete** `src/param-decode.core.ts`.
   - Collapse parallel APIs (`reqStr` vs `reqStrField`, `reqPlainObj` vs `reqObjectValueCore`, `reqEnum` vs `reqEnumField`, `reqBool` vs `reqBoolField`, `optStr` vs `optStrField`, `optBool` vs `optBoolField`) into **one** strict API (`reqStr`, `optStr`, `reqNonEmptyStr`, `reqNum`, `optNum`, `reqInt`, `reqNonNegInt`, `reqBool`, `optBool`, `reqEnum`, `optEnum`, `reqObj`, `optObj`, `reqStrArr`, `optStrArr`, `reqSqlStr`, `reqSqlNum`, `reqSqlBlob`, `assertClosedKeys`, `parseJsonValue`, `assertJsonText`, `assertNoDuplicateJsonKeys`).
   - Refactor `src/query-route.core.ts`, `src/ipc-codec.core.ts`, `src/template.core.ts`, `src/wire-decode.core.ts`, `src/external-view.core.ts` onto that single API.
2. **Purify `src/bytes.core.ts`:**
   - **Remove** `async collectCappedBytes` and `CappedByteReader` (moved to `W1-RUNTIME` `stream.adapter.ts`). `protocol` holds zero async I/O.
3. **Deduplicate & export canonical pure helpers:**
   - `src/object.core.ts`: Single `frozen`, `isPlainRecord(v: unknown): v is Readonly<Record<string, unknown>>`, `isJcsObject`, `isArrayOf`, `unknownArrayOf` (delete redundant `isJcsArray`). Export `type PatchPhase<TPhase, TPatch>`.
   - `src/object.core.ts` / `src/diagnostics.core.ts`: Delete duplicate `frozen` from `diagnostics.core.ts`.
   - `src/bytes.core.ts`: Export `hexOfBytesCore(bytes, upper?)`, `readU32LeCore`, `writeU32LeCore`, `readU32BeCore`.
   - `src/civil-date.core.ts` *(new)*: Export `floorDivCore`, `daysFromCivilCore`, `isLeapYearCore`, `parseHttpDateMsCore`, `formatAmzDateCore`.
   - `src/external-view.core.ts`: Export single `registeredViewKeyCore(provider, view)` (delete `externalViewKeyCore`).
   - `src/schema-traverse.core.ts`: Export `secretPathsCore(node, path)` and `mapValueWithSchemaCore(value, schema, transform)`.
   - `src/meta-tags.core.ts` *(new)*: Export `matchesMetaTagsCore(meta, tags)` (consumed by both `engine` and `ext-sdk` without coupling them).
   - `src/wire.types.ts`: Export `SecretLeakConfidence = "high" | "low"`.
   - `src/view-def.core.ts`: Export `viewColCore(name, type, field_class, opts?)` and unify `RegistryViewEntry` / `EngineRegistryView` / `ResolvedViewEntry` into **one** snake_case `ViewSpec` + `ResolvedViewSpec` (`id`, `sql`, `key_col`, `key_cell?`, `priority_col?`, `optional_params`, `params?`, `fence_cols`, `volatile_cols`, `secret_cols`, `root_only`, `columns`). Delete `EngineRegistryView`.
   - `src/template.core.ts`: Export shared `parseServerBinSpec` and `parseServerEnvSpec` (reused by `engine/instance-config.core.ts`).
   - `src/token-cage.core.ts`: Add `"skill"` to `assertTokenCage` kind union and export `estimateTokenCountCore(utf8Bytes)`.
   - `src/cli-help.core.ts` *(new)*: Export `renderHelpTextCore(opts)` (single generator for both `client` and `surface`).
   - `src/command-wire.core.ts`: Export `hasRequestedOutFileCore(input)`, `wireStr(wire, key)`, `parseDurationMsCore(raw)`, and canonical 12-verb `ParsedCommand` discriminated union (kills `client`'s `ShellCommand` duplicate).
4. **Split god-files:**
   - `src/manifest.core.ts` → `src/system-manifest.core.ts` + `src/root-config.core.ts` (delete `manifest.core.ts`).
   - `src/command-contract.core.ts` → `src/cli-flags.core.ts` (flag catalog + value validator) + `src/cli-verbs.core.ts` (verb rules) + `src/target.core.ts` (absorb `parseExternalViewTargetCore`, `isQueryTargetCore`, `isDataRepairTargetCore`, `messageOfTarget`, `deriveRequiredRightCore`).
   - `src/partition.core.ts`: Replace 8-mode `PartitionPolicy` mega-switch with explicit named pure functions (`resolveAdmissionPartition`, `resolveTurnPartition`, `resolveClaimPartition`, `resolveInsertPartition`, `resolveDryRunPartition`, `resolveFixturePartition`, `resolveFencePartition`).
5. **Fix IPC split-brain contracts (`src/ipc.types.ts`, `src/ipc-codec.core.ts`):**
   - **Canonical `state_epoch`:** Document and enforce `ChangefeedRowEntry.state_epoch` as the **post-write live partition epoch** on **both** `log.snapshot` and `log.tail` (zero `+1` delta).
   - **Pre-egress permit gate:** Add `IpcMethod` `"outbox.authorize"` (`{ io_id: string } → { authorized: boolean; error_code?: DiagnosticCode }`). Keep `signal.emit` banned from `IpcMethod`.
6. **Exit criteria:** `packages/protocol` passes `tsc --noEmit` + tests; zero async functions or `node:*`/`bun:*` imports anywhere in `packages/protocol/src/`.

---

## Wave 1 — Parallel Foundation Packages

### `W1-RUNTIME` | Scope: `packages/runtime/**`
**Mission:** Own all OS/host primitives cleanly, add kernel-enforced exclusive DB locking, and delete internal duplicates.

1. **OS exclusive lock (`src/lock.adapter.ts` *(new)*):**
   - Export `acquireExclusiveFileLock(lockPath: string): FileLockHandle` (`{ release(): void }`).
   - POSIX: `open` + `flock(LOCK_EX | LOCK_NB)` via `bun:ffi` (auto-released by kernel on `SIGKILL`—zero stale-lock split-brain). Windows: exclusive share-none handle (`LockFileEx` or non-sharing open). Fails typed immediately if held.
2. **Stream (`src/stream.adapter.ts`):** Absorb `async collectCappedBytes` and `CappedByteReader` from `W0-PROTOCOL`.
3. **FS (`src/fs.adapter.ts`):**
   - **Delete** `readBytesFile` (keep single `readFileBytes`).
   - **Delete** private `relEscapes` (import `relativePathEscapes` from `@capcli/protocol`).
   - Add `{ noFollow?: boolean; maxBytes?: number }` support directly on `readFileBytes`.
4. **Path (`src/path.adapter.ts`):** **Delete** private `relEscapes` (import `relativePathEscapes` from `@capcli/protocol`).
5. **HTTP (`src/http-server.adapter.ts`, `src/http-server.wire.ts`):**
   - **Delete** private `TimerHandle` and `afterMs` in `http-server.adapter.ts`; import from `./process.adapter.js`.
   - Export shared `formatTypedHttpError(status, message, code?)` & `formatJsonHttpResponse(body, status?)` from `http-server.wire.ts` (consumed by `rpc-http`, `webhook-http`, `mcp-http`).
6. **TLS & Keys (`src/tls.adapter.ts`, `src/crypto.adapter.ts`):**
   - **Delete** `readTlsFileCapped` in `tls.adapter.ts`; reuse `fs.adapter.ts`.
   - Export `writePrivateKeyFileAtomic(keyPath: string, pem: string): void` (enforces `0600` mode, atomic write + fsync) so `governance` and `surface` share one path.
7. **Sockets (`src/socket.adapter.ts`):** Remove redundant Unix path normalization already covered by `protocol/url.core.ts`; keep OS length/bind checks only.
8. **Anchored assets (`src/manifest-anchor.wire.ts`):** Export `resolveAnchoredAssetsDir(input)` consolidating `currentExecPath` + `fileUrlToPath` + `isBunfsPath` + `verifyAnchoredDirectory` (consumed by `governance` and `surface`).
9. **Exit criteria:** Zero duplicate helpers inside `runtime`; `runtime` exports `acquireExclusiveFileLock`, `collectCappedBytes`, `writePrivateKeyFileAtomic`, `resolveAnchoredAssetsDir`, `formatTypedHttpError`.

### `W1-SDK` | Scope: `packages/sdk/**`
**Mission:** Strip local duplicate decoders/phase patchers and consume `W0-PROTOCOL` SSOT.

1. **Types (`src/builder.phase.types.ts`, `src/external-view.types.ts`, `src/resource-scenario.types.ts`):**
   - **Delete** `SetPhase`, `SetExternalViewPhase`, `SetResourcePhase`; use `PatchPhase<TPhase, TPatch>` from `@capcli/protocol`.
2. **Decoders (`src/fail.core.ts`, `src/resource.core.ts`):**
   - **Delete** `isRecord`, `reqRecord`, `reqString`, `optString`, `reqNumber`, `stringArrayOf`; use `@capcli/protocol` (`isPlainRecord`, `reqStr`, `optStr`, `reqNum`, `optStrArr`, `assertClosedKeys`).
3. **Helpers (`src/schema.core.ts`):** Export `once` cleanly so `ext-sdk` reuses it.
4. **Exit criteria:** `tsconfig.json` and `tsconfig.worker.json` both pass; zero duplicate decoders or `Set*Phase` types.

### `W1-WIRE` | Scope: `packages/wire/**`
**Mission:** Fix `.core.ts` purity lie, remove duplicate decoders, add `outbox.authorize`.

1. **Re-tag `src/frame.core.ts` → `src/frame.wire.ts`** (async IPC handler dispatch is `.wire.ts`). Update `src/index.ts` and `src/client.wire.ts`.
2. **Delete** `optBool` (`frame.wire.ts`), `objArrayOf` (`client.wire.ts`), `codecFail` (`cursor.core.ts`); use `@capcli/protocol` `decode.core.ts` and `createCapcliError`.
3. **Add** `outboxAuthorize(req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse>` on `WireClient` (`src/client.wire.ts`).
4. **Exit criteria:** `wire` contains zero async functions in `*.core.ts` and zero redundant decoders.

---

## Wave 2 — Parallel Core Services & Extension SDK

### `W2-ENGINE` | Scope: `packages/engine/**`
**Mission:** Eradicate kernel split-brain, eliminate `EngineRegistry` case schizophrenia, fix `.core.ts` purity violations, kill god-files, and delete all dupes.

1. **OS exclusive lock (`src/store-boot.wire.ts`):**
   - Acquire `acquireExclusiveFileLock(`${deriveStateDirFromDbPathCore(dbPath)}/private/capcli.lock`)` before opening any `rw` store; release inside `store.close()`. Fail typed if held (blocks concurrent daemons, offline CLI writes, and live-DB `restoreFromSnapshot`).
   - Seed `runtime_meta.instance_config_json` from `instance.json` once at boot/explicit reload and fail `E_ENV_MISMATCH` immediately on drift. `instance.json` is never read behind SQLite's back at runtime.
2. **Single sequence law + re-tag `store-txn.core.ts`:**
   - **Rename** `src/store-txn.core.ts` → `src/store-txn.wire.ts` (executes SQL + holds mutable subscriber set).
   - Replace raw `bumpWriteSeq` + `bumpCommitSeq` exports with **`bumpMutationSeq(db: StoreSession, kind: "meta" | "state")`**: `"meta"` bumps `write_seq`; `"state"` bumps **both** `write_seq` and `commit_seq` atomically.
   - **Fix `src/cell-repair.wire.ts`:** Call `bumpMutationSeq(db, "state")` inside the repair transaction (fixes silent stale-cache split-brain!).
   - **Fix `src/bus-admin.wire.ts` (`defaultBundleSwap`):** Delete the duplicate standalone `insertBundleChangedInTxn` + `bumpCommitSeq` path; route cutovers strictly through `cutover-commit.wire.ts` (`commitCutoverAtomic`), writing `applied_bundles`, `active_bundle_sha`, `bundle_changed`, and `bumpMutationSeq(db, "state")` in **one** `BEGIN IMMEDIATE`.
3. **Mirror fencing (`src/mirror.wire.ts`, `src/dispatch-admit.wire.ts`, `src/cutover-commit.wire.ts`, `src/permit.wire.ts`):**
   - Track a monotonic `fenced` latch on `EngineStore` triggered on HTTP `412` / `E_MIRROR_FENCED`; reject all subsequent `admitSignal`, `commitTurnPlan`, `commitCutoverAtomic`, and `revokePermit` calls with `E_MIRROR_FENCED` immediately.
   - When `mirror` is configured with `mirror_sync: true`, verify `head.json` epoch freshness before acknowledging `admitSignal` and `commitCutoverAtomic` (not only `revokePermit` and `at_most_once` IO).
   - Ensure `restoreFromSnapshot` (`backup-snapshot.wire.ts`) acquires the OS lock before overwriting `capcli.db` and pushing a restored mirror snapshot.
4. **Canonical `state_epoch` (`src/log.core.ts`, `src/log.wire.ts`):**
   - Emit the **post-write live `state_epoch`** on every `log.tail` row (matching `log.snapshot`). Delete pre-write epoch semantics.
   - Import `matchesMetaTagsCore` from `@capcli/protocol` (delete local copy).
5. **Pre-egress permit gate (`src/bus.wire.ts`, `src/bus.core.ts`):**
   - Handle `"outbox.authorize"` (right: `outbox:claim:<resource>`): verify `io_outbox.status === 'in_flight'`, leaf `permits.revoked_at IS NULL`, root `permits.revoked_at IS NULL`, `paused_until IS NULL OR <= nowMs`.
   - Split bus socket/token path helpers into `src/bus-paths.core.ts` (`busSocketPath`, `busTokenPath`) and `readBusToken`/`writeBusToken` from `src/bus.wire.ts`; delete duplicates from `src/supervisor.wire.ts`.
6. **Kill `EngineRegistry` camelCase fork (`src/registry.types.ts`, `src/registry.core.ts`, `src/store.wire.ts`):**
   - **Delete** `EngineRegistry`, `EngineRegistryCell`, `EngineRegistryResource`, `engineRegistryViewOf`. Use canonical snake_case `RegistryJson` + `ViewSpec` from `@capcli/protocol` directly inside `cachedEngineRegistry`.
   - Export `readActiveRegistry(store): RegistryJson | null` from `store.wire.ts` as the sole cached registry accessor.
7. **Kill duplicate helpers:**
   - Delete `registeredViewKeyCore` (`bus.core.ts`), `SecretLeakConfidence` (`schema-redact.core.ts`), `u32`/`readU32` (`wal.core.ts`, `bundle-archive.wire.ts`), `hex32` (`wal.core.ts`), `floorDivCore` (`s3.core.ts`), `assertSigClosedKeys` (`bundle-manifest-parse.core.ts`), `decompressCapped`/`decompressZstBytes` (`bundle-archive.wire.ts` → use `runtime.zstdDecompressBytesCapped`), `parseServerEnv`/`parseServerBin` (`instance-config.core.ts` → use `@capcli/protocol`), redundant wrappers in `registry-schema.core.ts`.
   - Refactor `schema-redact.core.ts` and `pii-synth.core.ts` onto `protocol`'s `mapValueWithSchemaCore`.
8. **Decompose god-files & fix blurred boundaries:**
   - `signal.wire.ts` + `signal-lifecycle.wire.ts` → `signal-store.wire.ts` (CRUD/dedup/cancel/replay/queries), `signal-claim.wire.ts` (2-phase claim, reclaim, pre-debit), `signal-admit.wire.ts` (admission/reply/denial inserts). Delete originals.
   - `dispatch-exec.core.ts` → extract `dry-run.core.ts` (all `*DryRun*` fns); move `assertAllSettledCore` into `dispatch.wire.ts`.
   - `permit.core.ts` → extract `approval-gate.core.ts` (`findApprovalGateCandidatesCore` + helpers).
   - `bus.wire.ts` + `supervisor.wire.ts` → extract shared `server-policy.core.ts` (`dataDir`, `binCmd`, `envForServerKind`, `spawnPolicyForServerKind`).
9. **Exit criteria:** Zero `bumpWriteSeq`/`bumpCommitSeq` outside `store-txn.wire.ts`; `cell-repair.wire.ts` bumps both; zero `*.core.ts` touching SQL or mutable state; zero camelCase `EngineRegistry`.

### `W2-EXT-SDK` | Scope: `packages/ext-sdk/**`
**Mission:** Close split-brain holes to match `capcli-ext-fs.md`'s bar, fix `.core.ts` purity, kill duplicates and mixed casing.

1. **Re-tag `src/query.core.ts` → `src/query.wire.ts`** (`async` user callback invocation is `.wire.ts`). Update `src/index.ts`, `src/runner.wire.ts`.
2. **Fix `ExtCursor` casing (`src/ext.types.ts`):** `{ to_seq: number; after_seq: number; bundle_sha: string | null }` (delete `toSeq`).
3. **Kill duplicates:**
   - Delete `SetViewPhase`, `SetSinkPhase` → use `PatchPhase` from `@capcli/protocol`.
   - Delete `once` → import from `@capcli/sdk`.
   - Delete `secretPaths`, `registeredViewKeyCore`, `assertClosed`, `isRecord`, `nonEmptyString`, `positiveInt`, `optionalPositiveInt`, `stringArray`, `errorCodeOf` → import from `@capcli/protocol`.
   - In `test-harness.wire.ts`, delete local `matchesMeta` → import `matchesMetaTagsCore` from `@capcli/protocol`.
4. **Fix split-brain bugs (`src/runner.wire.ts`):**
   - **Kill lazy cursor flush:** Delete `emptyPollsSinceFlush` / `seqsSinceFlush`; persist cursor atomically after every applied batch.
   - **Kill RAM-only `seenClean` leak:** Either persist `seenClean` keys alongside cursor or force snapshot rebuild on boot when `max_taint === "clean"`.
   - **Consume canonical post-write `state_epoch`** (no `+1` math).
   - **Default `onBundleChange` to `"rebuild"`**; reject `"noop"` when `change.schema_hash !== state.lastSchemaHash`.
5. **Exit criteria:** Zero `.core.ts` async functions; zero mixed-case types; zero lazy cursor window; clean restart preserves `clean_only` taint invariant.

### `W2-IO-SERVER` | Scope: `packages/io-server/**`
**Mission:** Close post-revocation egress split-brain, purify `webhook.core.ts`, fix leaky imports and duplicates.

1. **Pre-egress permit check (`src/driver.types.ts`, `src/io-exec.wire.ts`, `src/server.wire.ts`):**
   - Add `readonly authorizeOutbox?: (outboxId: string) => Promise<boolean>` to `IoHost`, wired to `client.outboxAuthorize` in `server.wire.ts` (required in `isolated` and daemon modes).
   - Call `authorizeOutbox` in `io-exec.wire.ts` **immediately before** `fetchWithHardenedRedirects`; if false, abort egress and settle `failed` with `E_PERMIT_REVOKED`.
2. **Purify `src/webhook.core.ts`:** Split pure parsing/field extraction/dedup (`webhook-parse.core.ts`) from async signature verification (`webhook-verify.wire.ts`). Delete `webhook.core.ts`.
3. **Fix leaky imports & duplicates:**
   - `server.wire.ts`: import `createVaultCacheCore` from `./vault-policy.core.js`, NOT `./vault.wire.js`.
   - **Delete** `createIoKernelClient` wrapper; callers use `createWireClient(kernelSocketTransport(...))` directly.
   - **Delete** `SecretLeakConfidence` (`secret-leak.core.ts`) and `civil-date.core.ts` → import from `@capcli/protocol`.
   - Standardize base64: use `runtime`'s `encodeBase64` in `*.wire.ts`, `protocol`'s `encodeBase64Pure` in `*.core.ts` only.
   - `webhook-http.wire.ts`: delete `typedHttpError` → use `runtime`'s `formatTypedHttpError`.
4. **Deterministic Vault precedence (`src/vault.wire.ts`):** Emit explicit `E_CONTRACT_VIOLATION` or deterministic audit event if an env secret (`CAPCLI_SECRET_V2_*`) collides with an existing `vault_file` (never silently shadow across daemon vs isolated peer).
5. **Exit criteria:** Zero HTTP egress fired for a revoked permit; zero `async` functions in `*.core.ts`; zero imports of `vault-policy` via `vault.wire.ts`.

### `W2-SQL-VIEW` | Scope: `packages/sql-view-server/**`
**Mission:** Adopt canonical `ViewSpec`, delete kernel-client wrapper, guarantee non-blocking RO queries.

1. Replace `EngineRegistryView` / `ResolvedViewEntry` with canonical `ViewSpec` / `ResolvedViewSpec` from `@capcli/protocol`.
2. **Delete** `createSqlViewKernelClient` wrapper (callers use `createWireClient(kernelSocketTransport(...))` directly).
3. Ensure `openSqlViewHandle` never holds open read transactions across ticks (prevents blocking `wal_checkpoint(TRUNCATE)`).
4. **Exit criteria:** Zero view-type translation wrappers; zero stale read txns; `view.core.ts` stays 100% pure.

---

## Wave 3 — Serial Governance

### `W3-GOVERNANCE` | Scope: `packages/governance/**`
**Mission:** Kill `GovernanceStore` alias, eliminate disk-env trust split-brain, break up `bundle-fs.wire.ts`, remove duplicate view proof & asset loaders.

1. **Delete `src/engine-store.wire.ts`:** Import `EngineStore` directly from `@capcli/engine`.
2. **Kill `parseRegistryJsonCore` bypasses** in `verify-tail.wire.ts` and `apply.wire.ts` → use `engine`'s `readActiveRegistry(store)`.
3. **Kill `env` split-brain (`src/bundle-trust.wire.ts`, `src/bundle-fs.wire.ts`):** Delete `readInstanceEnv(stateDir)`; accept explicit `runtimeEnv: RuntimeEnv` read from SQLite `runtime_meta.instance_config_json`.
4. **Kill `preferDirFiles = true` loophole (`src/bundle.wire.ts`):** `verifyStagedBundleSignature` verifies strictly the bytes SQLite commits/hydrates (or freshly staged canonical map). Never allow disk files to silently override DB artifacts.
5. **Split `src/bundle-fs.wire.ts`:**
   - `bundle-fs.wire.ts`: bundle dir materialization/reading & `contracts.d.ts` writes only.
   - `bundle-env.wire.ts`: `readBundleTrustEnv` + signing key paths.
   - `bundle-sig-fs.wire.ts`: sig read/write helpers.
6. **Reuse `W0` / `W1` primitives:**
   - `bundle-trust.wire.ts`: replace local key-file atomic write with `runtime`'s `writePrivateKeyFileAtomic`.
   - `ts-lib-cache.wire.ts`: replace local anchored-dir lookup with `runtime`'s `resolveAnchoredAssetsDir`.
   - `external-view.core.ts`: delete `secretPaths` → use `protocol`'s `secretPathsCore`.
   - `sql-proof.core.ts`: rename `cellTypeOf` → `sqlCellTypeOf` (kills collision with `protocol`).
   - Collapse `bundle-views-reprove.core.ts` duplicate proof orchestration into one shared `proveViewEntryCore` consumed by both `verify-views.wire.ts` and apply-time checks.
7. **Exit criteria:** Zero `GovernanceStore` alias; zero disk-env reads in `bundle-trust`; zero `preferDirFiles` override; `pending-apply.wire.ts` obeys table-owner rule.

---

## Wave 4 — Parallel Surface & Client

### `W4-SURFACE` | Scope: `packages/surface/**`
**Mission:** Kill `SurfaceStore`, kill 12x `parseRegistryJsonCore`, collapse 3-hop verb routing, close daemon/svc/vault split-brain, eliminate all dupes.

1. **Delete `SurfaceStore` alias** (`src/store.wire.ts`) → import `EngineStore` directly from `@capcli/engine`.
2. **Kill all `parseRegistryJsonCore` bypasses** (`emit`, `daemon-control`, `daemon-runtime`, `daemon-boot`, `svc-runtime`, `init-plan`, `permit`, `registry-projection`, `surface-apply`, `surface-verify`, `store.wire`, `bundle.wire`) → use `engine`'s `readActiveRegistry(store)`.
3. **Daemon lock & isolated peer sync (`src/daemon-boot.wire.ts`, `src/daemon-loop.wire.ts`, `src/svc-runtime.wire.ts`, `src/rpc-socket.wire.ts`):**
   - Acquire OS lock inside `openEngineStore` *before* `assertSocketUnbound` or `writeDaemonDiscovery`.
   - On `active_bundle_sha` change in `daemon-loop.wire.ts`, unconditionally restart `io` and `sql_view` peers via `supervisor.restartServer(...)` (never leave isolated children running stale `viewDefs`/`webhooks`/`endpoints`!).
   - Collapse duplicate `reloadWebhooks` assignment in `daemon-boot.wire.ts`.
   - Delete `assertVaultKeyReady` in `daemon-boot.wire.ts` → call `io-server`'s `assertVaultBackendReady`.
   - Refactor `renderSvcMetrics` (`svc-runtime.wire.ts`) to call `engine`'s `readEngineMetricsSnapshot` (delete raw SQL `count()` queries).
4. **Fix `permit-secret.wire.ts` ephemeral-cache lie:** When no daemon is running, refuse `vault.reload` typed (naming `capcli up`); reloading a throwaway process's RAM cache is dead code. Allow `vault.secret_set` strictly under the OS DB lock.
5. **Kill 3-hop verb router & cross-verb coupling:**
   - Merge `transport-dispatch.wire.ts` + `verb-route.wire.ts` + `verbs.wire.ts` into one flat `dispatch.wire.ts`.
   - Decouple `emit-admit.wire.ts` → `admit-signal.wire.ts` taking narrow `AdmitOptions` (no `EmitCommandOptions | PermitCommandOptions` union).
6. **Kill duplicate helpers & inverted deps:**
   - `sync-rows.wire.ts`: type exports via `BaselineCandidateRow` / `ScopeMetaCandidateRow` in `transport.types.ts` (delete `ReturnType<RawSyncDbHandle[...]>`!).
   - `bus-client.wire.ts`: delete `busSocketPath`/`busTokenPath`/`readBusToken`/`ipcErrorCode`/`createKernelBusClient` → use `engine` `bus-paths.core.ts` / `bus.wire.ts`, `protocol` `extractErrCode`, and `createWireClient(kernelSocketTransport(...))`.
   - `view-exec.wire.ts`: delete `toEngineViewEntry` → use `protocol` `ViewSpec`.
   - `sync-entity.wire.ts`: delete `hasRequestedOutFile` → use `protocol` `hasRequestedOutFileCore`.
   - `inspect-projection.core.ts`: delete `msgOfTarget` → use `protocol` `messageOfTarget`.
   - `inspect-targets.wire.ts`: import `parseDurationMsCore` from `@capcli/protocol` (drop `@dyffr/contracts` import for it).
   - `caps-sync.core.ts` & `default-views.core.ts`: delete `capsCol`/`col` → use `protocol` `viewColCore`.
   - `surface-verify.wire.ts`: delete `skillTokenCount`/`assertSkillTokenCage` → use `protocol` `assertTokenCage("skill", ...)`.
   - `sync-error.core.ts`: delete `isUnknownRecord` → use `protocol` `isPlainRecord`.
   - `rpc-http.wire.ts`: delete `jsonResp` → use `runtime` `formatJsonHttpResponse` / `formatTypedHttpError`.
   - `assets-integrity.wire.ts`: use `runtime` `resolveAnchoredAssetsDir`.
   - `init-workspace.wire.ts`: use `runtime` `writePrivateKeyFileAtomic` (delete duplicate keygen/write helper).
   - `help-page.core.ts`: delegate rendering to `protocol` `renderHelpTextCore`.
   - `log-control.core.ts` & `bundle-schema.core.ts`: use unified `protocol/decode.core.ts`.
   - `transport-options.core.ts`: remove `prevalidated` flag and triple-parse; consume `protocol` `ParsedCommand`.
   - `surface.types.ts`: delete local `ParsedCommand` union → import from `@capcli/protocol`.
7. **Fix profile manifest:** `assets-src/profiles/knowledge-graph/system.manifest`: change `"capcli_version": "1"` → `"1.0.0"`. (Do **not** edit `entry.js`; `W5-GATES-BUILD` deletes and generates it.)
8. **Exit criteria:** Zero `SurfaceStore`; zero `parseRegistryJsonCore` outside `engine`; single dispatch module; isolated children restart on cutover; zero `prevalidated` flag.

### `W4-CLIENT` | Scope: `packages/client/**`
**Mission:** Kill `@dyffr/contracts` fork/adapter, collapse triple flag parsing and error-mapping cascade, consume `W0-PROTOCOL` SSOT.

1. **Delete `src/dyffr-app.adapter.ts` and all forked `@dyffr/contracts` types** (`TransportApp`, `TransportInvocationInput`, `AxisFlags`) from `src/transport.types.ts`. Import them directly from `@dyffr/contracts`. Rename remaining client-local types (`BlobPutResult`, `TransportProgressEvent`) to `src/client.types.ts`.
2. **Delete duplicates:**
   - `cli-parse.core.ts`: delete `parseDurationMs`, `wireStr`, and local `ShellCommand` union → import `parseDurationMsCore`, `wireStr`, `ParsedCommand` from `@capcli/protocol`.
   - `cli-help.core.ts`: delegate to `protocol` `renderHelpTextCore`.
   - `output-delivery.wire.ts`: delete `hasRequestedOutFile` → use `protocol` `hasRequestedOutFileCore`.
   - `rpc-http-client.wire.ts` & `mcp-http.wire.ts`: delete `material()` and duplicated TLS env parsing → reuse `runtime/tls.adapter.ts`.
   - `mcp-http.wire.ts`: delete `jsonError` → use `runtime` `formatTypedHttpError`.
3. **Collapse error mapping:** Unify `mapHttpTransportError`, `mapInvokeHttpError`, `mapOperatorHttpError` into a single mapper inside `src/rpc-error.core.ts`.
4. **Exit criteria:** Zero `dyffr-app.adapter.ts`; zero `ShellCommand` duplicate; single validation pass via `@capcli/protocol`.

---

## Wave 5 — Parallel CLI, Gates/Build & Docs

### `W5-CLI` | Scope: `packages/cli/**`
**Mission:** Make `cli` genuinely thin, `@dyffr`-free, and lock-aware.

1. **Delete `src/argv.adapter.ts`**; import `readProcessArgv` directly from `@capcli/runtime`.
2. **Clean `tsconfig.json`:** Delete every `@dyffr/*` `paths` override.
3. **Fix `src/svc.wire.ts`:** Import `startIoServer`/`startSqlViewServer` directly from `@capcli/io-server` / `@capcli/sql-view-server` (so declared `package.json` deps match AST edges 1:1).
4. **Fail-closed offline routing (`src/channel.wire.ts`):** If `<stateDir>/private/capcli.lock` is held by a live daemon, never fall back to `runOfflineCli` on transient socket probe errors—fail typed naming the endpoint.
5. **Exit criteria:** Zero `@dyffr` strings in `packages/cli/**`; zero `argv.adapter.ts`; declared deps == AST imports.

### `W5-GATES-BUILD` | Scope: `scripts/gate/**`, `scripts/build-packages.wire.ts`, `.jscpd.json`, `packages/surface/assets-src/profiles/**/private/extensions/*/entry.js`
**Mission:** Close every gate loophole so none of these regressions can ever re-enter; generate `entry.js` from `*.ext.ts`.

1. **`.jscpd.json`:** Lower thresholds to `minTokens: 25`, `minLines: 3` (non-test `src/`).
2. **`scripts/gate/layers.core.ts` & `scripts/gate/law-checks.core.ts`:**
   - **Ban inside ANY `*.core.ts`:** `async` functions, `StoreSession`/`SqliteSession`/`db.` calls, mutable module/closure `Map`/`Set`/subscriber collections.
   - **Ban inside `*.wire.ts`:** `export type X = ReturnType<...>` and pass-through `export type X = Y` aliases.
   - **Ban `bumpWriteSeq`/`bumpCommitSeq`:** Allow solely `bumpMutationSeq` inside `engine/src/store-txn.wire.ts`.
   - **Ban `parseRegistryJsonCore`** outside `packages/engine/src/store.wire.ts` & `packages/engine/src/registry.core.ts` (and `test/`).
   - **Ban `@dyffr`** inside `packages/cli/tsconfig.json`.
   - **Enforce `package.json` deps ↔ AST edges** (explicit asset-only allowlist: `surface → @capcli/sdk` only).
   - **Ban 1-line local `const fail =` / `const contractError =` / `const codecFail =` wrappers** referencing `createCapcliError`.
3. **`scripts/build-packages.wire.ts`:** Bundle `packages/surface/assets-src/profiles/*/extensions/*.ext.ts` → `packages/surface/assets/profiles/*/private/extensions/*/entry.js` at build time; **delete** hand-mirrored `private/extensions/*/entry.js` files from `assets-src/`.
4. **Exit criteria:** `bun run gate --strict --full` enforces all new laws; zero hand-maintained `entry.js` copies in git.

### `W5-DOCS` | Scope: `docs/capcli.architecture.md`, `docs/capcli.project-structure.md`, `docs/capcli.demo.md`, `docs/extension/capcli-ext-fs.md` *(Never hand-edit `docs/package-graph.md`)*
**Mission:** Eliminate all doc rot, ghost files, stale counts, broken demos, and spec split-brain claims.

1. **`docs/capcli.architecture.md`:**
   - Fix duplicated `blobs / permits / sched/workers` lines in §0 ASCII diagram.
   - Remove ghost claims (`packages/sdk/src/crypto.adapter.ts`, `Bun.CryptoHasher`, `~150 LOC` for `@capcli/wire`).
   - Update §1.5: `sql-view-server` accesses SQLite solely via `@capcli/runtime`.
   - Lock new Day-1 laws: OS `flock` exclusive lock (`capcli.lock`), `bumpMutationSeq`, post-write `state_epoch` on **both** `log.snapshot` and `log.tail`, `outbox.authorize` pre-egress permit gate, single `commitCutoverAtomic` `bundle_changed` path, SQLite-authoritative `instance_config`, `isolated` peer restart on cutover, `preferDirFiles` eliminated, `ext-sdk` atomic cursor + clean-only restart invariant.
   - Document `governance` and `surface` actual dependency edges honestly.
2. **`docs/capcli.project-structure.md`:**
   - Delete stale package counts (`11 workspaces`, `All 8 packages`) and **delete all hand-typed file maps and ghost filenames** (`crypto.adapter.ts`, `stdio.adapter.ts`, `jcs.core.ts`, `dsl.wire.ts`, `runner.wire.ts`, `errors.core.ts`, `json-schema.core.ts`, `fence.core.ts`, `privacy.core.ts`, `constants.wire.ts`, `dyffr-sync.wire.ts`). Point solely to generated `docs/package-graph.md`.
   - Sync dependency table with actual 12-package graph and hardened gate laws (`.jscpd.json` 25/3, `.core.ts` SQL/async ban, `*.wire.ts` alias ban, `bumpMutationSeq`).
   - Unify table name to `applied_bundles` (delete `bundles` drift).
3. **`docs/capcli.demo.md`:**
   - Replace callback `prefetch` syntax with `bind.payload()` / `bind.state()`.
   - Fix `escrowOrderFixtures` / `highValueApprovalFixture()` wiring and missing `CellMessages`/`CellStates` imports.
   - Fix `CAPCLI_ENDPOINT="http://127.0.0.1:8443"` (or add `--rpc-tls-cert`/`--rpc-tls-key` to `capcli up`).
   - Confirm `capcli_version: "1.0.0"` matches all `assets-src/profiles/*/system.manifest`.
4. **`docs/extension/capcli-ext-fs.md`:**
   - Replace the pre-write `tail.state_epoch + 1` rule with canonical **post-write `state_epoch`** matching `log.snapshot`.
   - Specify read-your-buffer semantics for uncommitted RAM writes across `WRITE` and `close()`.
   - Specify `.last_error` concurrency semantics (include `seq`, `path`, and atomic last-error overwrite contract, or per-client scoping).
5. **Exit criteria:** Zero ghost filenames, zero stale counts, zero broken SDK snippets in `docs/`; `docs/capcli.architecture.md` matches the implementation 1:1.

---

## Wave 6 — Final Gate & Codegen (Serial Orchestrator)

### `W6-FINAL-GATE` | Scope: repo-wide verification only
Run in order; **zero edits except regenerated `docs/package-graph.md`:**

```bash
bun run scripts/gate/package-graph.wire.ts
bun run lint
bun run typecheck
bun run gate --strict --full
bun run test
bun run build
bun run verify:pack
bun run compile
# Reproducibility check: second build + compile produces identical SHA-256 across packages/*/dist/**/* and dist/capcli
git status --porcelain
```

**Done means:**
- Every command exits `0`.
- Coverage stays `>= 0.90` aggregate lines/functions.
- `dist/capcli` `< 160 MiB`, deterministic across two consecutive builds.
- `git status --porcelain` shows only intentional diff (clean after commit).
- `docs/package-graph.md` shows 12 packages, zero ghost edges, zero unused deps outside `surface → @capcli/sdk` asset allowlist.
