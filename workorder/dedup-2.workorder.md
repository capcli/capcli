```markdown
# WORKORDER: Day-1 Canonical Architecture Refactor (4 Parallel Agents)

## 0. Absolute Laws (Non-Negotiable)

1. **Zero backward compatibility.** No shims, no deprecated flags/params, no alias re-exports, no legacy-v1 fallbacks, no `Omit`/`Pick` migration scar tissue, no `_unused` parameters. Delete dead code on sight.
2. **Zero layer leaks across `{types, core, adapter, wire}`.** Every file ends in `.types.ts`, `.core.ts`, `.adapter.ts`, `.wire.ts`, or `index.ts`.
   - `*.types.ts` — **Types only.** Zero runtime emit (`const`, `class`, `function`, `enum`, regex, JS string literals forbidden).
   - `*.core.ts` — **100% pure deterministic logic & frozen constants.** Zero `node:*`, `bun:*`, `@capcli/runtime`, I/O, `Date.now`, `Math.random`, env, fs, network, sockets, timers, `process`, or mutable module globals (`let`, global `Map`/`Set` caches).
   - `*.adapter.ts` — **Thin imperative boundary only.** Wraps `node:*`, `bun:*`, `fetch`, fs, sqlite, crypto, env, process, sockets, subprocesses. Zero business policy, URL/XML/status/schema validation rules, or hidden singleton caches.
   - `*.wire.ts` — **Composition & orchestration only.** Glues `.core.ts` + `.adapter.ts` + cross-package APIs. Zero direct `node:*`/`bun:*` imports, zero `*Core` functions defined inside `.wire.ts`, zero mutable module singletons.
3. **One canonical vocabulary.** `@capcli/protocol` owns JCS/UTF-8/Base64/guards/DiagCode/SQL-lex/help/URL/RPC-frame. Ban duplicate imports from `@dyffr/contracts` for `encodeUtf8`/`decodeUtf8`/`isJsonObject`/`parseJsonValue` when `@capcli/protocol` already provides them. Use `DiagCode.*` exclusively—delete all `DIAGNOSTIC_CODE_*` aliases. Use `snake_case` consistently on wire/DB/registry objects (`ViewDefinition` matches `RegistryViewEntry`—kill casing translation).
4. **Strict acyclic package DAG.**
   - `protocol`, `contracts` → *(none)*
   - `runtime` → `protocol`
   - `sdk` → `contracts`, `protocol`
   - `engine` → `protocol`, `runtime`
   - `governance` → `contracts`, `engine`, `protocol`, `runtime`, `sdk`, `typescript`
   - `client` → `protocol`, `runtime`, `@dyffr/contracts`
   - `surface` → `contracts`, `engine`, `governance`, `protocol`, `runtime`, `sdk`, `@dyffr/*` *(DROP `@capcli/client`)*
   - `cli` → `client`, `protocol`, `runtime`, `surface`, `@dyffr/contracts` *(DROP `@capcli/engine`, `@capcli/governance`)*
5. **No pass-through barrels or 1-function micro-files.** `client/index.ts` and `surface/index.ts` export only their own symbols—never re-export `@capcli/runtime` or `@capcli/protocol`. No trivial 1-line wrapper modules.
6. **Zero overlapping writes.** Each agent writes **exclusively** inside its assigned package directories.

---

## 1. Frozen Cross-Agent Contracts (Code Against These Exact Symbols)

Agent 1 creates/moves these canonical exports; Agents 2–4 import them directly and delete local duplicates:

### `@capcli/protocol`
- `bytes.core.ts` *(replaces `bytes.types.ts`)*: `concatBytes`, `encodeBase64Pure`
- `enums.core.ts`, `limits.core.ts`, `patterns.core.ts`, `commands-spec.core.ts`, `flag-specs.core.ts` *(runtime values moved out of `*.types.ts`)*
- `diagnostics.types.ts` *(types only)* + `diagnostics.core.ts`: `CapcliDomainError`, `UnimplementedError`, `DIAGNOSTIC_CODES`, `DIAGNOSTIC_META`, `createDiagnostic`, `createCapcliError`, `extractErrCode`, `isEnoent`
- `errors.core.ts`: absorbs `mapViewSigCode(code: string): DiagnosticCode` *(deleted from `client/error-map.core.ts`)*; no `DIAGNOSTIC_CODE_*` constants
- `reflect.core.ts`: `ownPropValue`, `createWithDescriptors`, `applyWithArg` *(moved out of `primitives.core.ts`)*
- `primitives.core.ts`: absorbs `stripUndefined` *(from `validators.core.ts`)*; single canonical `isJcsObject` (remove `isPlainObject` vs `isJcsObject` ambiguity—`isJcsObject` everywhere)
- `sql-scan.core.ts` *(moved from `engine/sql-scan.core.ts`)*: `isSqlIdentStart`, `isSqlIdentPart`, `SqlStringLiteral`, `readSqlString`, `skipQuotedSql`, `skipCommentSql`, `stripSqlLiteralsAndComments`, `SqlParamMatch`, `matchSqlParamAt`, `sqlParamNames`, `rewriteSqlParams`
- `manifest-anchor.core.ts` *(NEW)*: `ManifestAnchor`, `parseManifestAnchorCore`, `assertManifestHashesCore` *(replaces duplicate logic in `governance/ts-lib.core.ts` and `surface/assets-integrity.adapter.ts`)*
- `http-policy.core.ts` *(NEW)*: `assertHttpBindPolicy`, `hostHeaderOk`, `httpRequireBearer`, `formatJsonHttpError`, `parseRawHttpRequest`, `formatRawHttpResponse` *(replaces duplicated policy across `mcp-http`, `rpc-http`, `engine/http`)*
- `url.core.ts`: `parseBindAddr` (canonical—replaces `client/addr.core.ts:parseHostPort`), absorbs `assertMirrorUri` *(deleted from `client/addr.core.ts`)*
- `argv-parse.core.ts` *(NEW, merges `argv.core.ts` + `meta.core.ts` + `client/flags.core.ts` + `client/transport-cli.core.ts`)*: single canonical parser `parseMetaAction`, `parseShellInvocation`, `scanOutputFormat`, `wantsJsonFormat`, `rejectBannedFlags`, `bannedFlagsInText`; `flag-validate.core.ts` validates **once** at boundary
- `help.core.ts` *(moved from `client/help.core.ts` + `client/help-env.core.ts`)*: `buildCliHelpText(verb?: CapcliVerb): string`
- `rpc-frame.core.ts` *(moved from `client/rpc-frame.core.ts`, pure)*: `bindBearerToFrame(body: string, token: string | null, eq: (a: string, b: string) => boolean): string | null`
- `rpc-codec.core.ts` *(generic JCS wire envelope core, zero `@dyffr/contracts` dep)*: `buildWireEnvelopeCore`, `parseWireEnvelopeCore`, `encodeResultFrameCore`, `decodeResultFrameCore`, `toRpcErrorObjectCore`
- `turn-id.core.ts` *(split from `jcs.core.ts`)*: `deriveTurnUuid`
- `target.core.ts`, `partition.core.ts`, `approval-gate.core.ts`, `prefetch.core.ts` *(split from `grammar.core.ts`)*
- `state-dir.core.ts`, `frame.core.ts` *(split from `payload.core.ts`)*
- `engine.types.ts` / `system.types.ts`: unify `ViewDefinition` / `RegistryViewEntry` field casing (`snake_case` everywhere); `SignalRecord.partition_key: string | null` required (no optional backfill scar)

### `@capcli/runtime`
- `crypto.adapter.ts`: single `encodeBase64` *(delete duplicate `encodeBase64Bytes as encodeBase64Pure` alias)*, `timingSafeTokenEq`, `timingSafeEqBytes`, `sha256Hex`, `sha256Bytes`, `hmacSha256Hex`, `hmacSha256Bytes`, `decodeBase64`, `decodeBase64Text`, `decodeHex`, Ed25519 helpers
- `sqlite.adapter.ts` *(NEW)*: low-level `bun:sqlite` open/pragma/magic-check/integrity/vacuum/quarantine/rebuild-lock primitives *(shared by `engine/sqlite-pool.adapter.ts` and `surface/sync-db.adapter.ts`)*
- `http-server.adapter.ts` + `http-server.wire.ts` *(NEW)*: single canonical HTTP server harness `startPolicyHttpServer(opts, handler, formatErr)` integrating TLS materialization, `Host` check, bearer auth classification, capping, and graceful drain *(consumed by `client/mcp-http.wire.ts`, `surface/rpc-http.adapter.ts`, `engine/http.adapter.ts`)*
- `manifest-anchor.adapter.ts` *(NEW)*: `verifyAnchoredDirectory(dir: string, expectedManifestSha256: string, expectedVersion?: string): Readonly<Record<string, string>>` *(uses `protocol/manifest-anchor.core.ts`)*
- `worktree.adapter.ts` *(NEW)*: `walkWorktreeEntries`, `readConfinedText`, `readConfinedBytes`, `relativizeWorkspacePath`, `resolveWorkspaceDir`, `pkgRootFromEntry` *(strips app-domain `skillMdPath`/`writeSkillMdFile`/`writeSecretFile`/`readPayloadFileSafe`/`readWorktreeBlobSafe` out of `fs-safe.adapter.ts`)*
- `compress.adapter.ts` *(NEW)*: `zstdCompressBytes`, `zstdDecompressBytes`
- `terminal.adapter.ts` *(NEW)*: `stringWidth`
- `fs-safe.adapter.ts`: remove unused `_opts` from `readDirEntriesSync`; remove app-domain helpers; delete `writeSecretFile` (callers use `writeAtomicBytes(..., { mode: 0o600 })`)

### `@capcli/engine` (consumed by Agent 3 & Agent 4)
- `EngineStoreHandle`: attaches explicit per-handle `registryCache` + `configCache` + `vaultCache` + `viewSqlCache` + `verifySlot` *(zero module singletons)*
- Single canonical names *(aliases deleted)*: `repairQuarantinedCell`, `commitCutoverFullAtomic`, `reclaimExpiredLeases`, `reclaimDeadEpochLeases`, `waitCorrSettled`, `replayDlqSignal`, `writeVaultSecret`, `reloadVaultCache`, `rotateVaultSecrets`, `synthesizePii` (from `pii-synth.core.ts` via `privacy.wire.ts` deleted → exported directly from `engine/index.ts`)
- Deletes `engine/sql-scan.core.ts`, `engine/privacy.wire.ts`, `engine/sqlite-signals-query.wire.ts`
- `store-bundle.wire.ts` exposes `verifyHydratedBundle` & `hydrateBundleArtifacts`; `execution-context.wire.ts` owns `workerOpts()` (no `storeWorkerOpts` copies in `governance`)

### `@capcli/governance` (consumed by Agent 4)
- Single bundle FS/signing API via `governance/bundle-fs.adapter.ts` + `governance/bundle.wire.ts` *(absorbs `apply-sign.wire.ts`)*
- `verifySystemArchive` in `governance/verify-run.wire.ts` *(absorbs `verify.wire.ts`)*
- Exports `recordDenialAndCheckThrash` from single `governance/thrash.wire.ts` *(deletes `thrash.core.ts`)*

---

## 2. Parallel Agent Assignments

### AGENT 1 — Foundation (`packages/protocol`, `packages/contracts`, `packages/runtime`)
**Write scope:** `packages/protocol/**`, `packages/contracts/**`, `packages/runtime/**` ONLY.

1. **Purge runtime code from every `*.types.ts`:**
   - Split `diagnostics.types.ts` → `diagnostics.types.ts` + `diagnostics.core.ts`.
   - Move `bytes.types.ts` → `bytes.core.ts`; `enums.types.ts` → `enums.core.ts` (keep pure union types in `enums.types.ts` only if needed); `limits.types.ts` → `limits.core.ts`; `patterns.types.ts` → `patterns.core.ts`; `commands.types.ts` → `commands-spec.core.ts`; `flag-specs.types.ts` → `flag-specs.core.ts`.
   - Audit `packages/contracts/src/**` for strict pure `.types.ts`.
2. **Unify core primitives & delete duplicate vocabularies:**
   - Delete `DIAGNOSTIC_CODE_*` constants; `DiagCode.*` only.
   - Move `stripUndefined` → `primitives.core.ts`; move `ownPropValue`, `createWithDescriptors`, `applyWithArg` → `reflect.core.ts`.
   - Collapse `isPlainObject`/`isJcsObject` → single `isJcsObject`.
   - Add `assertClosedKeys` overload/factory directly in `decode.core.ts` so downstream callers never wrap it 7×.
   - Add `contractError(msg, usage?)` once in `diagnostics.core.ts` so downstream callers never re-declare it 9×.
   - Add `sql-scan.core.ts` (from `engine/sql-scan.core.ts` spec), `manifest-anchor.core.ts`, `http-policy.core.ts`, `help.core.ts`, `rpc-frame.core.ts`, `rpc-codec.core.ts`.
   - Move `assertMirrorUri` → `url.core.ts`; `mapViewSigCode` → `errors.core.ts`.
   - Split `grammar.core.ts` → `target.core.ts`, `partition.core.ts`, `approval-gate.core.ts`, `prefetch.core.ts`.
   - Split `jcs.core.ts` → `jcs.core.ts` + `turn-id.core.ts`.
   - Split `payload.core.ts` → `dot-path.core.ts` (`pickJsonField`), `state-dir.core.ts`, `frame.core.ts`.
   - Rename `validators.core.ts` → `resource-validate.core.ts`.
   - Merge `argv.core.ts` + `meta.core.ts` → `argv-parse.core.ts` (single canonical parser supporting both capcli shell & dyffr-style flags in ONE pass); keep `flag-validate.core.ts` as single boundary validator; fold `init-args.core.ts` + `verb-subcommands.core.ts` cleanly if redundant.
   - Unify `ViewDefinition`/`RegistryViewEntry` casing (`snake_case`) and make `SignalRecord.partition_key: string | null` required.
3. **Purify `@capcli/runtime`:**
   - Fix `crypto.adapter.ts` self-shadowing `encodeBase64Bytes as encodeBase64Pure`; export one `encodeBase64`.
   - Extract `compress.adapter.ts` (`zstdCompressBytes`, `zstdDecompressBytes`) and `terminal.adapter.ts` (`stringWidth`) from `process.adapter.ts`.
   - Create `sqlite.adapter.ts`, `http-server.wire.ts` (wrapping `http-server.adapter.ts` + `protocol/http-policy.core.ts`), `manifest-anchor.adapter.ts`, `worktree.adapter.ts`.
   - Strip `skillMdPath`, `writeSkillMdFile`, `writeSecretFile`, `readPayloadFileSafe`, `readWorktreeBlobSafe`, `_opts` from `fs-safe.adapter.ts`.
   - Expose explicit `index.ts` barrels with zero aliases.

---

### AGENT 2 — Storage & Execution Engine (`packages/engine`)
**Write scope:** `packages/engine/**` ONLY.

1. **Delete legacy/duplicate files & wrappers:**
   - Delete `sql-scan.core.ts` (import `@capcli/protocol`), `privacy.wire.ts`, `sqlite-signals-query.wire.ts`, `vault.types.ts` (merge into `vault.core.ts` or `driver.types.ts`).
   - Delete pass-through aliases: `repairQuarantinedCellDb` wrapper, `commitCutoverFullAtomicRaw` wrapper, `dispatch.wire.ts` 1-line re-exports, `vault.wire.ts` (`setVaultSecret`, `reloadVaultCache` duplicate, `rotateVaultSecrets` duplicate).
   - Delete dead params: `_signedPayload` (`webhook.core.ts`), `_errMessage` (`io.core.ts`), `_nowMs` (`vault.wire.ts`).
   - Delete `DIAGNOSTIC_CODE_*` imports; `DiagCode.*` only.
   - Delete `closedKeys`/`assertClosedSigKeysCore` wrappers; call `assertClosedKeys` directly.
   - Delete `ClaimSignalRow` intersection hack & `partition_key?` optionality; `partition_key` is required in `store.types.ts`.
2. **Eliminate global mutable singletons & redundant parsing:**
   - Attach per-handle `registryCache`, `configCache`, `vaultCache`, `viewSqlCache` to `EngineStoreHandle` internals in `sqlite-pool.adapter.ts` (built atop Agent 1's `runtime/sqlite.adapter.ts`).
   - Kill `cachedEngineRegistryAdapter` global and all uncached `parseEngineRegistryCore` call sites (`admission.wire.ts`, `dispatch-target.core.ts`, `sqlite-signals-lease.wire.ts`, `store-boot.wire.ts`, `store.wire.ts`).
   - Pass `ExecutionContext` through tick/request stacks instead of re-querying `readInstanceConfig`/`readActiveRegistryJson`.
3. **Collapse 13 `dispatch-*` files into 4 cohesive pipeline stages:**
   - `dispatch-admit.core.ts` + `dispatch-admit.wire.ts` *(absorbs `admission-checks`, `admission-policy`, `admission`, `fence`, `dispatch-admission`, `dispatch-target`)*
   - `dispatch-claim.wire.ts` *(claim batch, lease check, prefetch, turn context)*
   - `dispatch-exec.core.ts` + `dispatch-exec.wire.ts` *(absorbs `dispatch-turn`, `dispatch-turn-context`, `dispatch-fault`, `dispatch-dryrun`, `dry-run-cell`, `dry-run-io`, `dry-run`, `dispatch-prefetch`)*
   - `dispatch-commit.core.ts` + `dispatch-commit.wire.ts` *(absorbs `dispatch-plan`, `dispatch-plan-fault`, `dispatch-finalize`)*
   - `dispatch.wire.ts` *(thin tick entrypoint only)*
   - Delete local `resolveIoRes` copy (use shared schema resolver).
4. **Split junk drawers & restore `{core, adapter, wire}` purity:**
   - `sqlite-signals-write.wire.ts` + `sqlite-signals-lease.wire.ts` + `sqlite-signals-query.wire.ts` → `sqlite-signals.wire.ts` (DB CRUD/lease/DLQ/cancel/query) + `wait.wire.ts` (async polling loop only).
   - `sqlite-views.wire.ts` → readonly SQL view execution only; move cell summaries & ambiguous counts → `sqlite-metrics.wire.ts`.
   - `sqlite-blobs.wire.ts` → move `sweepLifecycleRows` into `journal-archive.wire.ts`.
   - `sqlite-permits.wire.ts` → move denial counters/penalties into `sqlite-denials.wire.ts`.
   - `privacy-leak.core.ts` → `secret-leak.core.ts` + `pii-synth.core.ts` + `blob-policy.core.ts`.
   - `vault.adapter.ts` → extract `vault-policy.core.ts` (pure normalization/header rules); remove module-level secret cache & logged-once set (live on `VaultCache` handle).
   - `http-egress.adapter.ts` → extract pure URL/header validation into `http-egress.core.ts`; `s3.adapter.ts` → extract pure XML/URL/status logic into `s3.core.ts` (merge with `s3-sigv4.core.ts`).
   - `http.adapter.ts` → replace custom HTTP server boilerplate with Agent 1's `runtime/http-server.wire.ts`.
   - `store.core.ts` → `store-schema.core.ts` (DDL/migrations/fingerprint) + `store-policy.core.ts` (path/pragma/env/disk). Move `assertMigrationShapeCore` out of `store-boot.wire.ts`.
   - Merge `registry-decode*.core.ts` + `registry.core.ts` into `registry.core.ts` + `registry-schema.core.ts` using canonical `snake_case` view definitions (no camelCase remapping).
   - `bundle-manifest*.core.ts`: reuse `protocol/manifest-anchor.core.ts` where overlapping; keep `store-bundle.wire.ts` clean.
   - Clean `engine/index.ts`: explicit canonical exports only, zero aliases.

---

### AGENT 3 — SDK & Governance (`packages/sdk`, `packages/governance`)
**Write scope:** `packages/sdk/**`, `packages/governance/**` ONLY.

1. **`packages/sdk`:**
   - Collapse `runner.wire.ts` + `worker.wire.ts` → single `worker.wire.ts` (`createWorkerRunnerCore` parameterized with `trusted: boolean`). Delete duplicate 3-export file.
   - Delete dead stub `never` throws (`resource`/`scenario`) unless strictly required by the worker export contract—if required, document in one line.
   - Ensure `*.types.ts` emit zero JS; ensure `cell-normalize.core.ts` emits canonical `snake_case` registry/view shapes directly.
   - Clean `sdk/index.ts` explicit barrel.
2. **`packages/governance`:**
   - Rename lying `.types.ts` files: `bundler-bootstrap.types.ts` → `bundler-bootstrap.core.ts`, `ts-lib-anchor.types.ts` → `ts-lib-anchor.core.ts`.
   - Update `sql-lex.core.ts` to import SQL scan primitives from `@capcli/protocol` (zero `engine/sql-scan` dep).
   - Delete `DIAGNOSTIC_CODE_*` imports; `DiagCode.*` only.
   - Replace `ts-lib.core.ts` + `ts-lib-cache.adapter.ts` manifest integrity checks with Agent 1's `protocol/manifest-anchor.core.ts` + `runtime/manifest-anchor.adapter.ts`.
   - Delete duplicated `storeWorkerOpts` in `upcast.wire.ts` and `verify-run.wire.ts` (use `engine` `loadExecutionContext(store).workerOpts()`).
   - Deduplicate `ioKey` (single helper in `scenario-outbox.wire.ts` or `scenario.core.ts`).
   - Delete local `resolveIoRes` in `graph-fixtures.core.ts`.
   - Merge `thrash.core.ts` + `thrash.wire.ts` → single `thrash.wire.ts`.
   - Merge `apply-sign.wire.ts` into `bundle.wire.ts` (one cohesive owner for bundle stage/sign/verify/reprove/hydrate). Export clean `bundle-fs.adapter.ts` API for `surface` to reuse.
   - Merge `verify.wire.ts` into `verify-run.wire.ts` (single orchestrator; delete inverted filename).
   - Split junk drawers:
     - `ast-util.core.ts` → extract pure POSIX path ops into `posix-path.core.ts` (keep pure AST utils in `ast-util.core.ts`).
     - `contracts-dts.core.ts` → move `assembleStagedBundleCore` to `bundle-seed.core.ts`.
     - `sql-params.core.ts` → split SQL directive parsing into `sql-directives.core.ts`.
     - `staging.adapter.ts` → extract pure cell-path parsing & LOC counting into `staging.core.ts`.
     - `graph-fixtures.core.ts` + `graph-verify.core.ts` + `graph-checks.core.ts` → cohesive `graph-refs.core.ts`, `graph-fixtures.core.ts`, `graph-security.core.ts`.
   - Clean `governance/index.ts` explicit barrel; zero `Core` inside `.wire.ts`; zero module singletons.

---

### AGENT 4 — Transport, Surface & CLI (`packages/client`, `packages/surface`, `packages/cli`)
**Write scope:** `packages/client/**`, `packages/surface/**`, `packages/cli/**` ONLY.

1. **Break inversions & fix `package.json` dependencies:**
   - Remove `@capcli/client` from `packages/surface/package.json`. Import `VerbResult`, `CaughtFailure`, `buildCliHelpText`, `assertMirrorUri`, `mapViewSigCode`, `bindBearerToFrame`, `rpc-codec.core.ts` helpers directly from `@capcli/protocol`.
   - Remove `@capcli/engine` and `@capcli/governance` from `packages/cli/package.json`. Move all store/keygen/permit/openapi/journal/PII orchestration from `cli/init*.wire.ts` and `cli/lifecycle.wire.ts` into `surface/init*.wire.ts` and `surface/lifecycle.wire.ts`.
   - Strip ALL `@capcli/runtime` and `@capcli/protocol` re-exports from `client/index.ts` and `surface/index.ts`. `cli/` imports runtime/protocol symbols directly from their source packages.
2. **Delete duplicates, aliases, micro-files & globals:**
   - Delete `client/help.core.ts`, `client/help-env.core.ts`, `client/rpc-frame.core.ts`, `client/rpc-codec.core.ts` (use `@capcli/protocol` canonical versions; keep only thin `@dyffr/contracts` type binding if needed).
   - Delete `client/flags.core.ts` + `client/transport-cli.core.ts` duplicate parsers; consume Agent 1's single `protocol/argv-parse.core.ts` + `protocol/flag-validate.core.ts`. Delete `_parsed` in `surface/dyffr-options.core.ts`; single validation pass.
   - Delete `client/addr.core.ts:parseHostPort` & `assertMirrorUri` (use `protocol/url.core.ts`).
   - Delete `client/bin-io.adapter.ts` (inline in `client/bin-main.wire.ts`), `cli/argv.adapter.ts` (read `process.argv` in `cli/bin.wire.ts`), `client/presentation.types.ts` (delete `ClientVerbResult` alias; use `VerbResult<FramePayload>` directly), `surface/runtime.wire.ts` (inline mirror lookup), `surface/skill-sync.wire.ts` (merge into `surface/skill.wire.ts`), `surface/permit-args.core.ts` (fold into `surface/permit.wire.ts` or `protocol/verb-args.core.ts`), `surface/daemon-discovery.adapter.ts` (fold into `surface/daemon-runtime.wire.ts` or `runtime` adapter).
   - Delete `client/stdio.adapter.ts:writeStderrPayload` (keep `writeStderrError` only) and `writeStdoutFrame` alias (`writePrimaryFrame` only).
   - Delete `client/archive.wire.ts:readWorkspaceBlobSource` and `surface/archive.wire.ts:readWorkspaceBlobSource` duplication — compose Agent 1's `runtime/worktree.adapter.ts` + `protocol/blob-mime.core.ts` cleanly.
   - Delete `client/archive.wire.ts:collectWorktreeArchive` duplication — use `runtime/worktree.adapter.ts` + `protocol/archive.core.ts`.
   - Delete `surface/fs-bundle.adapter.ts` duplicate bundle reads — reuse Agent 3's `governance/bundle-fs.adapter.ts`.
   - Delete `surface/assets-anchor.types.ts` → `assets-anchor.core.ts`; replace `assets-integrity.adapter.ts` internals with Agent 1's `protocol/manifest-anchor.core.ts` + `runtime/manifest-anchor.adapter.ts`.
   - Replace `surface/sync-db.adapter.ts` custom SQLite open/corruption/quarantine/lock with Agent 1's `runtime/sqlite.adapter.ts`; delete `cacheHmacKey` global (hold on `SyncDbHandle`).
   - Delete global `viewSqlCacheFor` (`surface/view-exec.wire.ts`), global `acquireVerifySlot` (`surface/surface-verify.wire.ts`), and module-level `let resolveStopped` (`client/main-shell.wire.ts` → use local `Promise.withResolvers<void>()` / `AbortController`).
   - Delete all local `contractError`/`contractFail`/`assertKnownKeys`/`assertKnownResponseKeys`/`assertRpcFrameKeys` wrappers; use `protocol` directly.
   - Delete `DIAGNOSTIC_CODE_*` imports; `DiagCode.*` only.
3. **Unify HTTP servers, `SKILL.md`, and split junk drawers:**
   - Replace duplicated TLS/Host/Bearer/error boilerplate in `client/mcp-http.wire.ts` and `surface/rpc-http.adapter.ts` with Agent 1's `runtime/http-server.wire.ts`.
   - Split `client/mcp-stdio.wire.ts` (stdio only) from `client/mcp-http.wire.ts` (HTTP only).
   - Extract `createRpcGate` / `drainActive` out of `surface/rpc-http.adapter.ts` into `surface/rpc-gate.wire.ts`.
   - Consolidate `SKILL.md` into `surface/skill.core.ts` (render/drift) + `surface/skill.adapter.ts` (path/IO) + `surface/skill.wire.ts` (sync); stop `client/rpc-client.wire.ts` from owning `SKILL.md` writes directly (return via generic worktree file sink).
   - Split `client/main-shell.wire.ts` → `main-shell.wire.ts` + `control-emit.wire.ts`.
   - Move `registerCliEntrypoint` out of `client/stdio.adapter.ts` into `cli/bin.wire.ts`.
   - Split `client/rpc-client.wire.ts` → `rpc-transport.wire.ts` (TransportApp + arg/blob encoding) + `worktree-sync.wire.ts`.
   - Split `client/error-map.core.ts` → `error-classify.core.ts` + `error-frame.core.ts`.
   - Split `surface/daemon-runtime.wire.ts` → `daemon-runtime.wire.ts` + `mirror-sync.wire.ts`.
   - Make `surface/data.wire.ts` symmetric (extract `runDataReconcileIoVerb` or split per subcommand group).
   - Fix `Core`-in-`.wire.ts`: move `computeSnapshotShaCore` (`dyffr-sync.wire.ts`) & `receiptOutResultCore` (`dyffr.wire.ts`) into `.core.ts`.
   - Slim `packages/cli/src/` down to: `bin.wire.ts`, `remote-bin.wire.ts`, `channel.wire.ts`, `channel-loader.adapter.ts`.
   - Remove `@dyffr/contracts` UTF-8/JSON duplicate imports in `surface` and `client` — use `@capcli/protocol`.

---

## 3. Mandatory Mechanical Verification Gate (Run After All 4 Agents Merge)

Every check below must return **0 violations / exit 0**:

```bash
# 1. Zero runtime emit in any *.types.ts
rg -n '^(export )?(const |let |var |class |function |enum )' packages/*/src/*.types.ts

# 2. Zero node:/bun:/@capcli/runtime imports in *.core.ts or *.types.ts
rg -n 'from "(node:|bun:|@capcli/runtime)' packages/*/src/*.core.ts packages/*/src/*.types.ts

# 3. Zero direct node:/bun: imports in *.wire.ts
rg -n 'from "(node:|bun:)' packages/*/src/*.wire.ts

# 4. Zero *Core declarations inside *.wire.ts or *.adapter.ts
rg -n '(function|const) \w+Core\b' packages/*/src/*.wire.ts packages/*/src/*.adapter.ts

# 5. Zero legacy aliases / banned constants / dead underscore params
rg -n 'DIAGNOSTIC_CODE_|encodeBase64Bytes as|writeStderrPayload|writeStdoutFrame|setVaultSecret|ClientVerbResult|ClaimSignalRow' packages/
rg -n 'from "@dyffr/contracts".*(encodeUtf8|decodeUtf8|isJsonObject|isJsonArray|parseJsonValue)' packages/
rg -n ',\s*_[a-zA-Z]\w*:' packages/*/src/

# 6. Zero module-level mutable state in *.core.ts / *.wire.ts
rg -n '^let |^(export )?const \w+ = new (Map|Set|WeakMap)\(' packages/*/src/*.core.ts packages/*/src/*.wire.ts

# 7. Zero inverted package dependencies
rg -n '"@capcli/client"' packages/surface/package.json
rg -n '"@capcli/(engine|governance)"' packages/cli/package.json
rg -n 'sql-scan' packages/governance/src/ | rg '@capcli/engine'

# 8. Zero duplicated assertClosedKeys/contractError wrappers
rg -n 'const (closedKeys|assertKnownKeys|assertKnownResponseKeys|assertRpcFrameKeys|assertManifestKeys|assertClosedSigKeysCore|contractError|contractFail)\b' packages/*/src/

# 9. Full strict typecheck + build + tests (isolatedDeclarations, exactOptionalPropertyTypes, noUnused*)
bun x tsc --build packages/protocol packages/contracts packages/runtime packages/sdk packages/engine packages/governance packages/client packages/surface packages/cli
bun test
```

## 4. Merge Order & Handoff Rule
1. Merge **Agent 1** → confirm `protocol`/`contracts`/`runtime` typecheck green.
2. Merge **Agent 2** and **Agent 3** → resolve only exact import-path typos if any (zero new design changes).
3. Merge **Agent 4** → run Section 3 verification gate verbatim. **Any violation blocks completion.**
```
