### Root Diagnosis
This repo is drowning in **lint-evasion trampoline architecture**: layers exist to appease mechanical rules (filename-suffix import checks, file/function length caps, `isolatedDeclarations`) rather than domain cohesion. You paid the full indirection tax *and still* shipped rampant copy-paste duplication and cross-layer drift.

---

### 1. Trampoline Redundancy (Zero-Logic Suffix Laundering)
Hundreds of `(...args: Parameters<typeof X>): ReturnType<typeof X>` wrappers exist solely to slap or strip `Core`/`Adapter`/`Surface`/`Cli` suffixes. They kill tree-shaking, bloat stack traces, and break Go-to-Definition.

* **3–5 hop ping-pong chains**:
  * `client/fs.adapter.ts` (`writeTextFileValue`) → `client/adapter-exports.wire.ts` (`writeTextFileAdapter`) → `surface/surface-exports.wire.ts` (`writeTextFile`) → `surface/adapter-exports.wire.ts` (`writeTextFileAdapter`) *and* `surface/fs.adapter.ts` (`writeTextFileAdapter`).
  * `client/client-exports.wire.ts` wraps `fn` → `fnCore`; `client/bare-exports.wire.ts` immediately re-wraps `fnCore` → `fn`. Pure circular theater.
  * `client/adapter-exports.wire.ts` exports 2–4 renamed aliases of the exact same function per caller (`decodeBase64` / `decodeBase64Surface`, `newTraceId` / `newTraceIdAdapter`, `nowMsCliAdapter` / `nowMsAdapter`, `readFileBytesAdapter` / `readFileBytesSurface`).
* **Hollow package shell**: 8 of `cli/src/`'s files (`flags.core.ts`, `format.core.ts`, `meta.core.ts`, `rpc-client.adapter.ts`, `rpc-client.wire.ts`, `rpc-endpoint.wire.ts`, `scaffold.core.ts`, `stdio.adapter.ts`) are pure 1-line trampolines to `@capcli/client`.
* **Inverted suffix semantics**:
  * `protocol/protocol-net.wire.ts` flips suffixes arbitrarily: `concatBytesCore`→`concatBytes`, `encodeBase64Pure`→`encodeBase64PureCore`, `parseBindAddr`→`parseBindAddrCore`, `isLoopbackHostCore`→`isLoopbackHost`, `validateResourceSpec`→`validateResourceSpecCore`.
  * `protocol/protocol-core.wire.ts`: `deriveTurnUuid`→`deriveTurnUuidCore`.
  * `engine/http-egress.wire.ts` exports `assertRedirectAllowedAdapter`; `engine/engine-platform.wire.ts` strips `Adapter` off internal helpers; `engine/sqlite-backup.wire.ts` wraps 5 `sqlite-file.adapter.ts` functions 1:1.

---

### 2. Verbatim Duplication & Active Drift (Correctness/Security Bombs)
* **Security-critical fork — bundle signature verification**: `engine/store-bundle.wire.ts` re-implements V2 manifest/sig verification separately from `governance/bundle-manifest.core.ts` (`sigFail`/`sigContractFail`/`assertClosedSigKeys`/`sigStr`/`bundleTrustAnchor`/`signedFileMap` vs `sigFail`/`sigContractFail`/`assertClosedKeys`/`reqStr`/`trustAnchor`/`parseManifestFile`). Any rule patch in one silently opens a bypass in the other.
* **Presentation DTO fork (already drifted)**: `client/presentation.types.ts` duplicates 17 types from `surface/projection.types.ts` + `surface/surface.types.ts` (`Caps*`, `Inspect*`, `DriftEntry`, `VerbResult`, `CaughtFailure`, `SurfacePresentation`, `VerifyPresentation`, `FixtureDryRunResult`). Already out of sync:
  * `client`'s `InspectCellResult` dropped `indexes`, `refs`, `rights`, `prefetch`, `observed_transitions`, `coverage`, and inlined `live` instead of `LiveCellSummary`.
  * `client`'s `InspectCorrResult` dropped `signals` and `pending_signals`.
  * `client`'s `CapsResult.pending_applies` is `{ id }[]` vs `PendingApplyRow[]`.
* **Exact file/function clones (`client` ↔ `surface` ↔ `cli`)**:
  * `client/blob-mime.core.ts` ≡ `surface/blob-mime.core.ts` (all 11 functions identical; `surface-exports.wire.ts` already imports client's copy!).
  * `client/archive.core.ts` (`mapBlobRefs`) ≡ `surface/archive.core.ts` (`mapBlobRefsCore`).
  * `client/policy.core.ts` (`pickJsonField`, `resolveStateDir`, `assertJcsObject`, `hasRequestedOutFile`) ≡ `surface/jcs-payload.core.ts` + `surface/sync-options.core.ts`.
  * `client/failure.wire.ts` (`mapSurfaceFailure`) ≡ `surface/dyffr.wire.ts` (`mapSurfaceFailure`).
  * `client/shell.types.ts` (`ExtractedShellArgs`) ≡ `cli/cli.types.ts` (`ExtractedShellArgs`).
  * `cli/bin-io.adapter.ts` + `cli/bin-main.wire.ts` ≡ `client/bin-io.adapter.ts` + `client/bin-main.wire.ts` + `client/bin-meta.core.ts`.
  * `cli/channel.wire.ts` + `cli/mcp-channel.wire.ts` ≡ `client/remote-main.wire.ts` (`emitVersion`, `emitHelp`, failure handlers, headers, `runMcp*`, `serveMcpHttp*` with identical `resolveStopped` hacks).
  * `cli/bin-main.wire.ts` (`wantsJson`) ≡ `client/cli-serve.wire.ts` (`wantsJsonFormat`).
  * `client/rpc-blob.wire.ts` (`receiptOutFrame`) overlaps `surface/dyffr.wire.ts` (`receiptOutResultCore`).
* **Shadow dry-run logic**: `engine/dispatch-dryrun.core.ts` (`collectPermitDenials`, `collectContextDenials`) forks admission/pre-turn checks from `engine/dispatch-turn.core.ts` (`assertPreTurnPermitCore`) and `fence.core.ts`. Drift guarantees dry-run lies.
* **FS / OS / Crypto / Net clones**:
  * **4x path confinement**: `client/fs.adapter.ts` (`confinedTarget`), `client/rpc-client.adapter.ts` (`escapesBase`), `client/stdio.adapter.ts` (`isPathInsideDir`), `engine/fs-safe.adapter.ts` (`assertConfinedPath`).
  * **2x atomic writes + 1 bypass**: `client/fs.adapter.ts` (`writeAtomicBytes`) vs `engine/fs-safe.adapter.ts` (`writeFileAtomicAdapter`) — while `surface/daemon-discovery.adapter.ts` ignores both and calls raw `mkdirSync`/`writeFileSync`/`renameSync`.
  * **2x dir walkers**: `client/walk.adapter.ts` vs `engine/fs-safe.adapter.ts` (`walkSafeDirAdapter`).
  * **3x `wrapFsErr`**: `client/fs.adapter.ts`, `surface/fs.adapter.ts`, `surface/fs-bundle.adapter.ts`.
  * **2x `pkgRootFromEntry`**: `governance/staging.adapter.ts`, `surface/fs.adapter.ts`.
  * **4x TLS material loading & 3x HTTP bind/auth policy**: `client/mcp-http.wire.ts`, `client/rpc-http-client.adapter.ts`, `surface/rpc-http.adapter.ts`, `engine/http.adapter.ts`.
  * **3x `isLoopbackHost`**: `protocol/url.core.ts`, `engine/http-egress.adapter.ts` (+ `isLoopbackAddress`), `engine/s3.adapter.ts`.
  * **3x control-char checks**: `protocol/primitives.core.ts` (`hasCtrlCharCore` + `hasForbiddenStringCharCore`), `client/http-request.core.ts` (`hasControlChar`).
  * **2x constant-time compare**: `client/http-request.core.ts` (`timingSafeTokenEq`) vs `engine/crypto.adapter.ts` (`timingSafeEqBufAdapter`).
  * **3x raw socket `pendingWrite`/`flushWrite` state machines**: `client/http-server.adapter.ts`, `client/rpc-client.adapter.ts`, `surface/rpc-socket.adapter.ts`.
  * **3x crypto adapters**: `client/crypto.adapter.ts`, `engine/crypto.adapter.ts`, `sdk/crypto.adapter.ts`.
  * **2x runtime adapters**: `client/runtime.adapter.ts`, `engine/runtime.adapter.ts` (`nowMs`, `sleepMs`, `traceId`/`uuid`, `stderrLog` vs `writeStderrJsonLogAdapter`).
  * **3x `reqSqlStr`/`reqSqlNum`**: `engine/sqlite-row.core.ts`, `surface/sync-rows.adapter.ts`, `surface/sync-db.adapter.ts`.
  * **4x SQL lexers/scanners**: `governance/sql-lex.core.ts`, `engine/sqlite-views.wire.ts` (`skipQuotedLiteral`/`skipSqlComment`), `engine/view.wire.ts` (`skipQuotedSql`/`skipCommentSql`), `surface/views.wire.ts` (`sqlParamNames`).
  * **6+ hand-rolled JSON validators** ignoring `protocol/decode.core.ts`: `governance/bundle-manifest.core.ts`, `engine/store-bundle.wire.ts`, `engine/instance-config.core.ts`, `surface/sync-options.core.ts`, `client/rpc-codec.core.ts`, `client/mcp-stdio.wire.ts`.
  * **5x schema traversal helpers** (`unwrapSchema`/`objectFields`/`schemaAtPath`/`unwrapOptional`): `governance/graph-fixtures.core.ts`, `graph-verify.core.ts`, `schema-diff.core.ts`, `sql-proof-expr.core.ts`, `contracts-dts.core.ts`.
  * **5x argv scanners**: `cli/bin-main.wire.ts`, `client/bin-meta.core.ts`, `client/meta.core.ts`, `client/flag-values.core.ts`, `client/flags.core.ts` (+ `BANNED_FLAGS` re-scanned in `surface/surface-verify.wire.ts`).
  * **9x `*SqlRow` / `*Row` shadow interfaces**: `Cell`, `Signal`, `IoOutbox`, `Journal`, `Permit`, `Bundle`, `RuntimeMeta`, `PendingApply`, `Blob` manually mirrored between `engine/sqlite-row.types.ts` and `store.types.ts`/`protocol/engine.types.ts`.
  * **Dual SDK DSL maintenance**: `sdk/worker.wire.ts` re-implements `WorkerBuilder`, `workerSchema`, `makeStateCfg`, `collectSignalUpcasts`, `buildWorkerModule` alongside `cell-builder.core.ts` + `cell-normalize.core.ts` + `schema.core.ts` + `dsl.wire.ts`.
  * **4x `SKILL.md` sync/render paths**: `cli/init.wire.ts`, `cli/init-workspace.wire.ts`, `surface/daemon-control.wire.ts`, `surface/surface-apply.wire.ts` (+ `client/rpc-client.wire.ts`).
  * **Scattered `utf8Bytes`/`decodeUtf8`**: rolled inline in `engine/http-egress.wire.ts`, `http.adapter.ts`, `webhook.core.ts` even though `@dyffr/contracts` exports both.

---

### 3. Uncohesiveness (Wrong Homes & Junk Drawers)
* **Blatant misplacements**:
  * `engine/view.wire.ts` exports all Ed25519 signing/verification/keygen functions (`signEd25519Sync`, `verifyEd25519Sync`, `generateEd25519KeyPairSync`, etc.).
  * `engine/permit.wire.ts` exports `setVaultSecret`.
  * `engine/worker.wire.ts` exports `assertRuntimeEnvConfig`.
  * `engine/sqlite-permits.wire.ts` holds `pending_applies` CRUD, `countAffectedCells`, `countLiveCellsByType`, and `readLeasedTurnCount`.
  * `engine/sqlite-backup.wire.ts` holds cold journal archival (`readColdJournalRows`, `deleteArchivedJournalRows`).
  * `engine/sqlite-journal.wire.ts` holds `readSignalsByCorrScoped`, `readPrometheusDbCounts`, `readAttentionSnapshot`, and shared SQL clause builders (`pushScopeClause`, `whereSqlOf`).
  * `client/addr.core.ts` defines `MAX_BUDGET_TOKENS`, `MAX_LIMIT_ROWS`, `MAX_TURN_BUDGET` (re-exported through `surface/args.core.ts` to `permit.wire.ts`).
  * `client/stdio.adapter.ts` holds filesystem traversal/deletion (`isPathInsideDir`, `resolveWorkspaceDir`, `resolvePathValue`, `listDirValue`, `removePathValue`, `relativePathValue`).
  * `client/rpc-client.adapter.ts` holds `writeConfinedClientFile` and `relativizeWorkspacePath`.
  * `client/rpc-blob.wire.ts` owns general output delivery (`deliverRemoteResult`, `writeRequestedOutFile`, `isDryRunInput`).
  * `engine/store.types.ts` defines `SIGNAL_PRIORITIES` while `protocol` owns `SignalPriority`.
* **God-files / stitched Franken-modules**:
  * `governance/bundle-seed.core.ts`: literally has a **mid-file `import` block** stapling `parseLoadedCellsCore`/`buildCellModulesCore`/`reproveBundleViewsCore` onto registry seed logic.
  * `engine/sqlite-meta.wire.ts`: mixes runtime meta, cutover commits, cell/signal upcasts, stale signal expiry, cell quarantine repair, active cell queries, and raw DDL execution.
  * `engine/data-lifecycle.wire.ts`: mashes blob storage, vault leak checks, PII synthesis, journal archival, backups, and mirror restore into one file.
  * `client/policy.core.ts`: transport JSON-schema builder + agent harness detection + TTY policy + session ID + token cage + state dir + JCS check + out-file check + dot-path picker.
  * `surface/sync-cache.core.ts`: DDL + HMAC framing + registry extraction + entity policy compilation + authz identity + query filters + fence merging + scope meta parsing + prefix matching.
  * `engine/dispatch-admission.core.ts`: fault extraction, target parsing, lease math, queue checks, turn ceiling, worker batch sizing, view fence defs, and `assertAllSettledCore`.
  * `governance/ast-alias.core.ts`: contains generic AST helpers (`diagAt`, `astDiagAt`, `hasAsyncMod`, `hasMutableContainer`, `isNonRefIdent`) that belong in `ast-util.core.ts`.
  * `surface/views.wire.ts`: mixes view SQL caching/execution, regex SQL param parsing, and the `status` verb + watch loop.
  * `governance/verify.core.ts`: mixes diagnostic formatting, report assembly, safe-retire, tenant isolation, fixture assertions, and graph checks.
* **Parameter explosion (missing domain structs)**:
  * `checkEmitIfState`: **14 positional args**; `buildDivergenceResult`: **14**; `planTurnFaultCore`: **11**; `startDaemonLoop`: **11**; `runLiveEmit`: **11**; `writeInitFiles`: **10**.
  * `daemon-boot.wire.ts` / `daemon-runtime.wire.ts` / `daemon-loop.wire.ts` thread a raw mutable `{ lease, failure }` object across 6+ functions instead of a cohesive mirror controller.
  * `engine/admission.wire.ts`, `dry-run.wire.ts`, `dispatch-exec.wire.ts`, `io-exec.wire.ts` each repeat `deriveStateDirFromDbPathCore` → `readInstanceConfig` → `readActiveRegistry` → `resolveVaultSecrets` with no shared turn/execution context loader.

---

### 4. Broken Package Boundaries & Concept Scattering
* **Dependency inversion failure**: `@capcli/engine` depends on `@capcli/client` just to borrow HTTP server/header/stream primitives (`startRawHttpServer`, `hostHeaderOk`, `strictBearerToken`, `readCappedStream`). Server runtime drags client code along.
* **Inverted `cli` ↔ `client` graph**: `client` depends on `@dyffr/cli`, `cli` depends on `client`, and `client/flag-values.core.ts` pulls `@dyffr/mcp` types straight into core flag parsing.
* **CLI arg validation smeared across 12 files in 4 packages**: `protocol/{verb-args,init-args,verb-subcommands}.core.ts`, `client/{args,flags,mcp-tools}.core.ts`, `surface/{transport-args,permit-args,dyffr-options}.core.ts`, `surface/{data,views,surface-apply}.wire.ts`. (`client/mcp-tools.core.ts` and `surface/transport-args.core.ts` duplicate `positionalKeysFor`/`specForWireKey`/`validatedSyncValue` verbatim.)
* **Partition-key & target resolution smeared across 8 places**: `protocol/grammar.core.ts`, `engine/dispatch-admission.core.ts`, `engine/dispatch-turn-context.core.ts`, `engine/sqlite-signals-claim.wire.ts` (`partOf`/`pkFromPayload`/`fixedModePart`), `engine/sqlite-signals-write.wire.ts` (`registryPartitionKey`/`deriveInsertPartition`), `engine/dry-run.wire.ts` (`cellPartsOf`), `governance/determinism.wire.ts` (`fixturePartitionKey`), `surface/fence-key.core.ts`.
* **Artificial internal splits**: `engine/vault.wire.ts` leaks 7 internal cache/path/rewrite helpers purely so `vault-rotation.wire.ts` can live next door. Same arbitrary split between `surface/dyffr-dispatch.wire.ts` (handles `query`/`inspect`) and `surface/verbs.wire.ts` (handles everything else).

---

### Top 5 Decisive Cuts (Execution Order)
1. **Kill the suffix-trampoline lint rule & delete all barrel ping-pong**: nuke `client/{bare,client,adapter}-exports.wire.ts`, `surface/{surface,adapter}-exports.wire.ts`, `engine/engine-platform.wire.ts`, and the 8 hollow pass-through files in `cli/src/`. Export directly from owning modules.
2. **Invert `engine → client` to zero**: move raw HTTP server, stream capping, atomic FS, confined path, dir walk, and TLS loading into a single shared runtime/io module (or `@capcli/protocol` for pure HTTP parsing/loopback/mime/control-char/timing-safe helpers). Delete the duplicate clones in `client`, `engine`, and `surface`.
3. **Unify the 3 drift bombs immediately**:
   * Single bundle manifest/sig verifier (kill `engine/store-bundle.wire.ts` fork).
   * Single canonical DTO source in `protocol`/`contracts` (kill `client/presentation.types.ts` fork).
   * Single admission/pre-turn policy core shared by live dispatch and `dry-run`.
4. **Consolidate `cli` + `client` binary/MCP/flags duplication**: one `ExtractedShellArgs`, one `bin-main`/`mcp-http`/argv scanner, one transport arg validator parameterized by verb spec.
5. **Re-home misplaced logic & collapse parameter soup**: move Ed25519 out of `view.wire.ts`, `setVaultSecret` out of `permit.wire.ts`, `pending_applies`/cell counts out of `sqlite-permits.wire.ts`, cold archival out of `sqlite-backup.wire.ts`, split `bundle-seed.core.ts`/`sqlite-meta.wire.ts`/`policy.core.ts`/`sync-cache.core.ts`, derive `*Row` types from `*SqlRow` (or keep one decode boundary), and replace 10–14-arg functions with typed context objects.
