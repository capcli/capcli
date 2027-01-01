 Day-1 Canonical Hardening Plan

## Global Non-Negotiables (Every Agent Fails Gate If Violated)
1. **Zero backward compat / zero aliases:** Delete replaced symbols, types, and wrappers in place. No `V2`/`Legacy`/`Compat` suffixes, no `export { X as Y }`, no `export type A = B`, no deprecated overloads.
2. **FCIS & layer law:** `*.types.ts` (closed contracts only) · `*.core.ts` (sync-pure, zero IO, zero `@capcli/runtime`) · `*.adapter.ts` (`node:*`/`bun:*` in `packages/runtime/src/*.adapter.ts` only; local imports `*.types.ts` only) · `*.wire.ts` (IO/orchestration; zero raw builtins; explicit `nowMs: number` on inner wire).
3. **Zero comments in code/config** (shebangs + functional directives only). Zero `any`, zero `as` casts (except `as const`), zero `!`, zero floating Promises, `snake_case` across wire/DB/IPC/registry.
4. **Strict scope:** Edit only files listed in your WO. Stop and report if a fix requires crossing into another WO's owned files.
5. **Proof required:** Every WO exits green on `bun run gate && bun run typecheck && bun test <pkg>`.

---

## Dependency Waves

```text
Wave 0:  WO-01 (protocol)  ||  WO-02 (sdk + example)
           ↓
Wave 1:  WO-03 (runtime)
           ↓
Wave 2:  WO-04 (wire + ext-sdk)  ||  WO-05 (io-server)  ||  WO-06 (sql-view-server)  ||  WO-07a (engine store/mirror/s3/blob)
           ↓
Wave 3:  WO-07b (engine dispatch/dry-run/redaction/ctx)  ||  WO-07c (engine bus/supervisor)
           ↓
Wave 4:  WO-08 (governance)  ||  WO-09 (surface)  ||  WO-10 (client)  ||  WO-11 (ext-fs)
           ↓
Wave 5:  WO-12 (scripts/gate + package-graph)  ||  WO-13 (docs)  →  WO-14 (parity/adversarial/CI proof)
```

*(Note: `WO-07a` runs before `WO-07b`/`WO-07c` because it locks `EngineStore`, mirror-gated txn API, and `driver.types.ts` contracts.)*

---

## Wave 0 — Leaf Contracts (Parallel)

### `WO-01` · `@capcli/protocol` — Pure Path Hoist, Typed IPC Table, Closed Unions, Kill Raw HTTP Parser
**Own:** `packages/protocol/src/{path.core.ts,ipc.types.ts,ipc-codec.core.ts,http.types.ts,http-policy.core.ts,cli-verbs.core.ts,index.ts}` + `packages/protocol/test/*`
**Do:**
1. Move pure POSIX string helpers `normPosix`, `dirOfPath`, `joinPosix`, `relativePosix` into `path.core.ts` (keep zero runtime deps). Export from `index.ts`.
2. Replace untyped IPC dispatch erasure with one exhaustive schema-driven table keyed by `IpcMethod` in `ipc-codec.core.ts`:
   - Export `decodeIpcRequest<M extends IpcMethod>(method: M, params: JcsObject): IpcRequestMap[M]`
   - Export `decodeIpcResponse<M extends IpcMethod>(method: M, raw: JcsValue): IpcResponseMap[M]`
   - Delete ad-hoc per-caller `reqStr`/`optStr` duplication helpers if orphaned.
3. Convert `ServerHealth` (`ipc.types.ts`) from optional-field soup into a closed discriminated union on `status: "up" | "down" | "degraded" | "rebuilding"` (`ok`, `high_water_commit_seq`, `lag_commit_seq`, `quarantined_count`, `degraded`, `rebuilding` required on live states; `last_exit_code`/`last_crash_at` typed on `"down"` / optional crash metadata only where valid).
4. Delete handwritten HTTP/1.1 parser from `http-policy.core.ts` (`parseRequestLine`, `splitHeaderLine`, `parseHeaderLines`, `parseHead`, `expectContinue`, `contentLengthBody`, `findCrlf`, `chunkedBody`, `trailerEnd`, `finishRequest`, `parseRawHttpRequest`, `formatRawHttpResponse`) and delete `RawHttpParseResult`, `RawHttpServerDeps`, `WritableSocket` from `http.types.ts`. Keep **only** policy helpers (`hostHeaderOk`, `assertHttpBindPolicy`, `httpRequireBearer`, `formatJsonHttpError`).
5. Replace `looksLikePayload` (`value.startsWith("{")`) heuristic in `cli-verbs.core.ts` with explicit grammar: positional payload accepted only when target is valid and token parses strictly via `parseJcs` or starts with `@`.
6. Decide and lock Node target truth in `packages/protocol/package.json` (`node >=18` stays).
**Accept:** Zero `raw HTTP parser` symbols; exhaustive `satisfies Record<IpcMethod, ...>` table compiles; tests cover `normPosix`/`relativePosix` edge cases, every `IpcMethod` decode/reject, and CLI payload grammar edge IDs starting with `{`.

### `WO-02` · `@capcli/sdk` — Derive `CellTurnCtx` + Fix Flagship Example
**Own:** `packages/sdk/src/{builder.phase.types.ts,index.ts}`, `packages/sdk/package.json`, `examples/escrow-system/cells/escrow_order/src/{logic.core.ts,saga.core.ts}` (if present), `packages/sdk/test/*`
**Do:**
1. Export derived `CellTurnCtx<TCellId, TMode, TState, TSelfMsg, TTaint = Taint>` directly over `CellContext<TMode, TState, TSelfMsg, TTaint, ContractSendMap, ContractIoMap, TCellId>` (plus `CellTurnView` / helper extraction doc parity). Zero duplicated method overload signatures.
2. Delete manual `EscrowBaseCtx` / `SagaCtx` mirrors in `escrow_order/src/*.core.ts` and replace with `CellTurnCtx`.
3. Add `"node": ">=18"` to `packages/sdk/package.json` `engines` (matches `architecture.md` §0; `sdk` has zero runtime/node/bun imports—if worker entry needs Bun, verify `tsc` build + Node import smoke test of main `.` export).
**Accept:** `escrow_order` typechecks with zero hand-copied `ctx` overload types; `sdk` main export passes `node -e` ESM import check.

---

## Wave 1 — Runtime Adapters

### `WO-03` · `@capcli/runtime` — `Bun.serve`, Socket Writer Move, Async Lock, FFI Guard
**Own:** `packages/runtime/src/{path.adapter.ts,socket.adapter.ts,http-server.adapter.ts,http-server.wire.ts,compose.wire.ts,lock.adapter.ts,index.ts}` + `packages/runtime/test/*`
**Do:**
1. **Delete** `normPosix`, `dirOfPath`, `joinPosix`, `relativePosix` from `path.adapter.ts` and `index.ts`. Zero re-export aliases.
2. **Move** `createSocketWriter`, `flushDrainedWriter`, `SocketWriter` from `http-server.adapter.ts` into `socket.adapter.ts` (preserves zero `adapter -> adapter` imports). Update `ipc-transport.wire.ts` import path.
3. **Replace** `startRawHttpServer` in `http-server.adapter.ts` with `Bun.serve` (TLS/mTLS via `tls` option, `idleTimeout`, `maxRequestBodySize`, streaming cap via `collectCappedBytes`, `hostHeaderOk`, `Origin` reject, bearer check, `maxConnections` semaphore in `http-server.wire.ts`). Enforce zero handwritten HTTP framing bytes.
4. **Make `withSqliteRebuildLock` async** in `compose.wire.ts` using `sleepMs` instead of `sleepSyncMs`. Grep and remove any other `sleepSyncMs` calls inside async paths.
5. Harden `bun:ffi` in `lock.adapter.ts` and `socket.adapter.ts`: wrap `localFree` in `try/finally` across every branch of `applyOwnerOnlyPipeDacl`; assert pointer-width/arch preconditions explicitly at load time (fail typed `E_SANDBOX_UNAVAILABLE` on unsupported ABI instead of silent corruption).
**Accept:** `http-server` passes streaming overflow (413), `Host` spoof, `Origin` reject, malformed chunked/CRLF smuggling tests via `Bun.serve`; `compose.wire.ts` contains zero `sleepSyncMs`; FFI tests pass on current OS and `localFree` runs on simulated failure.

---

## Wave 2 — Peers, Wire & Engine Store Kernel (Parallel)

### `WO-04` · `@capcli/wire` + `@capcli/ext-sdk` — Typed IPC Client & Harness
**Own:** `packages/wire/src/*`, `packages/ext-sdk/src/{runner.wire.ts,test-harness.wire.ts,define.core.ts}`, `packages/{wire,ext-sdk}/test/*`
**Do:**
1. Route `createWireClient` `call` through `decodeIpcRequest` / `decodeIpcResponse` from `@capcli/protocol`. Remove duplicated `decodeRowEntry`/`decodeLease`/`decodeVaultScan`/`decodeServerHealthCore` field-by-field parsers that duplicate the protocol IPC table.
2. Tighten `ext-sdk/src/test-harness.wire.ts` `dispatch` to consume typed `IpcRequestMap[M]` / return `IpcResponseMap[M]` (no `JcsObject` erase casts).
3. Update `ext-sdk/src/runner.wire.ts` `health()` to emit closed `ServerHealth` union (no missing required live fields).
**Accept:** Zero `JcsObject` coercion in `wire` client calls; `ext-sdk` tests pass.

### `WO-05` · `@capcli/io-server` — Typed Vault Dispatch, Cached DLP Forms, `Bun.serve` Webhook
**Own:** `packages/io-server/src/*`, `packages/io-server/test/*`
**Do:**
1. Type `handleVaultMethod` strictly over the vault subset of `IpcRequestMap`/`IpcResponseMap` via protocol's typed codec table.
2. Refactor `secret-leak.core.ts` + `vault.wire.ts` to **precompute** encoded leak forms once per secret value/fingerprint in `VaultCache` instead of rebuilding 14 permutations on every egress/admission scan. Add explicit minimum-length / high-vs-low confidence boundary tests. Do **not** add gimmicky extra encodings—real boundary is `sandbox` + `taint` + `Permit`.
3. Update `webhook-http.wire.ts` to consume the new `Bun.serve`-backed `startPolicyHttpServer` (keep exact 202/400/401/404/413/415/429 + `POST /webhooks/<resource_id>` + `Origin`/`Host` + `/metrics` bearer behavior).
**Accept:** Zero 14-form recomputation per `findVaultLeak` call (cache-hit verified); webhook HTTP contract tests green including `413` streaming overflow and smuggling attempts.

### `WO-06` · `@capcli/sql-view-server` — Typed IPC Handler & Closed `ServerHealth`
**Own:** `packages/sql-view-server/src/*`, `packages/sql-view-server/test/*`
**Do:**
1. Type `handleMethod` strictly over `query.route` / `health` / `repair` via protocol's `decodeIpcRequest` / `IpcResponseMap`.
2. Return closed `ServerHealth` union from `openSqlViewHandle().health()`.
**Accept:** Zero manual `queryRouteRequestOfParamsCore` duplication inside server handler; tests pass.

### `WO-07a` · `@capcli/engine` (Store, Mirror Write-Gate, Repo Seams, Blob SHA, S3 XML)
**Own:** `packages/engine/src/{store.types.ts,store-boot.wire.ts,store-txn.wire.ts,store-policy.core.ts,store.wire.ts,store-meta.wire.ts,mirror.wire.ts,mirror.core.ts,blob.wire.ts,s3.core.ts,s3.wire.ts,cell-repair.wire.ts,permit-table.wire.ts,signal-store.wire.ts,outbox.wire.ts,journal.wire.ts,journal-archive.wire.ts,metrics-table.wire.ts,instance-sync.wire.ts,backup-snapshot.wire.ts,driver.types.ts}`
**Do:**
1. **Seal `EngineStore`:** Delete public `session: SqlitePair`, delete public `txn.withDb`, delete exported `withEngineDb`. Keep `SqlitePair` hidden inside closure. Expose strictly:
   - `withReadonlyViewDb<T>(store, fn: (db: SqliteSession) => T): T` (RO handle only)
   - `withTableOwnerDb<T>(store, owner: "pending_applies", mode: StoreSessionMode, fn: (db: SqliteSession) => T): T` (single named table-owner gate)
   - Move `readSafeRetireMetrics(store)` directly into `metrics-table.wire.ts` / `engine`.
2. **Centralize Mirror Fencing inside `store-txn.wire.ts`:** Bind optional `MirrorBinding` onto `EngineStore` (or pass via `runMirroredWrite(store, mirror, fn)` mandatory gate). Enforce `assertMirrorNotFenced(store)` and `assertMirrorSyncVerifiableSync(store)` unconditionally **inside** `inImmediateTxn` (making it impossible for any write—including `pending_applies`—to mutate a `mirror_sync: true` DB unfenced). Delete every scattered manual `assertMirrorSyncVerifiableSync` / `assertMirrorNotFenced` call across table files.
3. **Explicit `EngineExecDeps` discriminated union** in `driver.types.ts`: replace optional-callback bag (`EngineHandleOptions`) with `"isolated" | "embedded" | "governance_snapshot"` variants.
4. **Decompose `ClaimedTurnContext`** in `driver.types.ts` into cohesive sub-records (`cell`, `permit`, `root`, `budget`, `fence`, `schemas`, `routing`).
5. **Switch `blob.wire.ts`** from pure-JS `sha256BytesHexPure` to `@capcli/runtime` native `sha256Bytes` (eliminates event-loop stall on 10 MB blobs).
6. **Harden `s3.core.ts` `parseS3ListXmlCore`:** handle XML namespaces/prefixes, numeric entities (`&#...;`, `&#x...;`), `&apos;`, CDATA rejection/unwrapping, and fail closed `E_MIRROR_IO` when `<IsTruncated>true</IsTruncated>` lacks `<NextContinuationToken>`.
**Accept:** Zero `store.session`, zero `withEngineDb`, zero scattered `assertMirrorSyncVerifiableSync`; test proves any write txn under `mirror_sync: true` without active lease fails `E_MIRROR_FENCED`; adversarial S3 XML fixtures pass; 10 MB blob hash uses native crypto.

---

## Wave 3 — Engine Execution & IPC Bus (Parallel, after `WO-07a`)

### `WO-07b` · `@capcli/engine` (Dispatch, Shared Dry-Run Fence, Log Redaction)
**Own:** `packages/engine/src/{dispatch.wire.ts,dispatch-admit.core.ts,dispatch-admit.wire.ts,dispatch-claim.wire.ts,dispatch-exec.core.ts,dispatch-exec.wire.ts,dispatch-commit.core.ts,dispatch-commit.wire.ts,turn-commit.wire.ts,execution-context.wire.ts,permit.wire.ts,outbox-ops.wire.ts,cutover.wire.ts,schema-redact.core.ts,worker.wire.ts,index.ts}` + `packages/engine/test/*`
**Do:**
1. Export `evaluateAdmissionFenceCore` from `dispatch-admit.core.ts` returning `PreTurnDenial | null`. Delete raw `fenceMatch: boolean` from `DryRunDenyInput`; make `evaluateDryRunWouldDenyCore` call `evaluateAdmissionFenceCore` directly (exact live/dry-run parity).
2. Adapt all callers to decomposed `ClaimedTurnContext`, explicit `EngineExecDeps`, and centralized mirror write gate (delete manual `assertMirrorFreshForWrite`/`shipMirrorForWrite` calls where the store gate now owns them; keep `flushMirrorCheckpoint` only for explicit pre-lease `at_most_once` / `permit revoke` / `stop` barriers).
3. **Close non-vault `@secret` `ctx.log()` leak hole:** extract all non-empty `.secret()` string leaf values from turn input, pre-state, and effects in `schema-redact.core.ts` (`collectSecretLeafStrings`), and scrub `output.logs` against both schema secret leaves and `redactVaultText` **before** persisting `logs_json` in `journal`.
4. Add NIST FIPS 180-4 / RFC 4231 parity test verifying `sha256HexPure`, `hmacSha256HexPure`, and `encodeBase64Pure` match `node:crypto` on empty, 55/56/64/119/128-byte, and multi-block UTF-8 payloads.
5. Reconcile `packages/engine/src/index.ts` exports (zero aliases).
**Accept:** Dry-run/live fence parity test green; test proving a cell calling `ctx.log(state.buyer.tax_ref)` (non-vault `@secret`) stores `"[REDACTED]"` in `journal.logs_json`; NIST parity test green.

### `WO-07c` · `@capcli/engine` (Typed IPC Bus & Supervisor)
**Own:** `packages/engine/src/{bus.core.ts,bus-peers.wire.ts,bus-router.wire.ts,server-launch.wire.ts}` + bus tests in `packages/engine/test/*`
**Do:**
1. Type `EmbeddedServerHandler`, `KernelBusHandler`, and `bus-router.wire.ts` handler table strictly over `{ readonly [M in IpcMethod]?: (req: IpcRequestMap[M], rights: readonly string[]) => Promise<IpcResponseMap[M]> }`. Decode once at frame boundary via `decodeIpcRequest`; encode via `IpcResponseMap`. Zero `JcsObject` erase casts, zero repeated `reqStr`/`optStr` inside handlers.
2. Emit closed `ServerHealth` union from `downHealthOf` / `healthOf` / `healthStatusOf`.
**Accept:** Adding a field to any `IpcRequestMap` entry produces a compile error in `bus-router.wire.ts` until handled; bus tests pass.

---

## Wave 4 — Downstream Consumers (Parallel)

### `WO-08` · `@capcli/governance` — Pure Cores, Sealed Engine Access
**Own:** `packages/governance/src/*`, `packages/governance/test/*`
**Do:**
1. Switch `ast-purity.core.ts`, `ts-typecheck.core.ts`, `bundler.wire.ts`, `staging.wire.ts`, and `bundle.wire.ts` to import `normPosix`, `dirOfPath`, `joinPosix`, `relativePosix` from `@capcli/protocol`. Zero `@capcli/runtime` imports in any `*.core.ts`.
2. Delete raw SQL from `safe-retire.wire.ts`—call engine `readSafeRetireMetrics(store)`.
3. Switch `pending-apply.wire.ts` callers (`apply.wire.ts`), `verify-views.wire.ts`, and `scenario-run.wire.ts` from `withEngineDb` to `withTableOwnerDb(store, "pending_applies", ...)` / `withReadonlyViewDb(store, ...)`.
4. Adapt `cutover.wire.ts`, `apply.wire.ts`, `determinism.wire.ts`, `scenario-run.wire.ts` to `EngineExecDeps` (`mode: "governance_snapshot"`).
5. Ensure `verify-full.wire.ts` skips `VACUUM INTO` live-copy only when live DB has zero cells/signals/bundles (fast empty-workspace path), keeping full live copy when non-empty.
**Accept:** `rg "@capcli/runtime" packages/governance/src/*.core.ts` returns zero matches; `rg "withEngineDb|\.session\b" packages/governance/src` returns zero matches.

### `WO-09` · `@capcli/surface` — Sealed Store, Async Sync Cache, Clean `tsconfig`
**Own:** `packages/surface/src/*`, `packages/surface/tsconfig.json`, `packages/surface/test/*`
**Do:**
1. Remove `paths` block hardcoding `../../node_modules/@dyffr/*/dist/index.d.ts` from `packages/surface/tsconfig.json` (resolve via standard workspace `NodeNext` exports).
2. Remove `withEngineDb` in `store.wire.ts`—route `listPendingAppliesForSurface` through `@capcli/governance` / `withTableOwnerDb`.
3. Replace optional callback bag in `engine-options.wire.ts` with explicit discriminated `EngineExecDeps` (`"isolated"` vs `"embedded"`).
4. Delete redundant manual `assertMirrorFreshForWrite` calls in `permit-secret.wire.ts`, `permit.wire.ts`, `surface-verify.wire.ts` now enforced by the engine write gate.
5. Switch `openRawSyncCacheDb` / `openSyncCacheDb` in `sync-cache.wire.ts` to `async` consuming async `withSqliteRebuildLock` (update callers `transport.wire.ts`, `up-command.wire.ts`).
6. Update `rpc-http.wire.ts` for `Bun.serve`-backed `startPolicyHttpServer`; update `ipc-transport` / `rpc-socket.wire.ts` to import `createSocketWriter` from `socket.adapter` export.
7. Decompose `daemon-boot.wire.ts` peer-wait / webhook-reload / discovery into cohesive functions only if needed for clarity—do **not** create a 13th package.
**Accept:** Zero hardcoded `../../node_modules/@dyffr` paths; zero `withEngineDb`; zero sync rebuild lock spin; all surface tests pass.

### `WO-10` · `@capcli/client` — Clean `tsconfig`, `Bun.serve` MCP Alignment
**Own:** `packages/client/tsconfig.json`, `packages/client/src/mcp-http.wire.ts`, `packages/client/test/*`
**Do:**
1. Remove hardcoded `../../node_modules/@dyffr/contracts/dist/index.d.ts` from `packages/client/tsconfig.json`.
2. Update `mcp-http.wire.ts` against `Bun.serve`-backed `startPolicyHttpServer` (verify 413 streaming overflow, `Host`/`Origin`, bearer auth, TLS).
**Accept:** `bun run typecheck` resolves `@dyffr/contracts` cleanly via workspace exports; MCP HTTP tests green.

### `WO-11` · `extensions/capcli-ext-fs` — Drop Duplicate Field Projection
**Own:** `extensions/capcli-ext-fs/src/schema.core.ts` + tests
**Do:**
1. Reuse `classifySchemaField` / `mapValueWithSchemaCore` / `unwrapSchemaMeta` from `@capcli/protocol` instead of maintaining a forked field-class projector (preserves zero `@capcli/engine` imports).
**Accept:** Zero duplicate field-class traversal; `capcli-ext-fs` round-trip/projection tests green.

---

## Wave 5 — Gates, Docs & Final Proof

### `WO-12` · `scripts/gate/**` — Lock Every Fixed Invariant Permanently
**Own:** `scripts/gate/*`, `docs/package-graph.md` (generated only)
**Do:** Add hard-fail AST gates:
1. `pure-core-no-runtime`: `packages/*/src/*.core.ts` outside `packages/runtime` cannot import `@capcli/runtime`.
2. `no-raw-sqlite-store-leak`: forbid `store.session`, `store.txn.withDb`, `withEngineDb` outside `packages/engine` (allow only `withReadonlyViewDb` and `withTableOwnerDb`).
3. `no-untyped-ipc-dispatch`: forbid raw `(method: IpcMethod, params: JcsObject)` handler maps in `engine`/`wire`/`io-server`/`sql-view-server`.
4. `no-handrolled-http-parser`: forbid `parseRawHttpRequest`/`chunkedBody`/`trailerEnd` outside `Bun.serve`.
5. `no-hardcoded-node-modules-paths`: forbid `node_modules/` inside `packages/*/tsconfig.json` `paths`.
6. Regenerate `docs/package-graph.md` via `bun run scripts/gate/package-graph.wire.ts`.
**Accept:** Negative plant test for each new rule fails gate; full `bun run gate --strict` passes.

### `WO-13` · `docs/**` — Kill Every Contradiction & Overclaim
**Own:** `docs/{capcli.architecture.md,capcli.project-structure.md,capcli.demo.md,capcli.landing-copy.md}`
**Do:**
1. `capcli.architecture.md` §2.10: `"JSON/CBOR RPC protocol"` → `"JSON/JCS RPC protocol"`.
2. `capcli.architecture.md` §5.3: Fix same-paragraph contradiction—embedded governance calls `commitCutoverAtomic` directly through `EngineStore`; only out-of-process callers use `bundle.swap` IPC.
3. `capcli.architecture.md` §2.4 & §8 (`VaultRef`): `"Engine memory"` → `"io-server memory (daemon memory only under profile: embedded)"`.
4. `capcli.project-structure.md` §2 & §5: Add `@capcli/sdk` to Node `>=18` list to match `architecture.md` §0 + `WO-02`; document `StructSpec` (closed internal wire decoding) vs `SchemaNode` (portable bundle/cell schema); document new `scripts/gate/` rules from `WO-12`; record centralized `store-txn.wire.ts` mirror-gate invariant.
5. `capcli.architecture.md` §2.4: Explicitly state 14-form `secret-leak.core.ts` is **accidental-leak DLP** (not an adversarial wall; Caesar/XOR/gzip bypass it; real containment is `sandbox` + `taint` + `Permit`), and confirm non-vault `@secret` values are scrubbed from `journal.logs_json`.
6. `capcli.demo.md`: Include `cells/escrow_order/src/logic.core.ts` / `saga.core.ts` using derived `CellTurnCtx` (passes `docs-check.wire.ts`).
7. `capcli.landing-copy.md`: Leave `[MOCK]` markers untouched—never fabricate benchmark numbers.
**Accept:** Zero cross-doc contradictions; `docs-check.wire.ts` green.

### `WO-14` · Cross-Mode Parity & Release Proof (Run Last, After All Waves Green)
**Own:** `packages/surface/test/*` (parity test file only) + CI execution
**Do:**
1. Add single parameterized parity suite executing `admit`, `emit`, `query`, `vault.scan`, `outbox.authorize`, and `bundle.swap` across **both** `profile: "embedded"` and `profile: "isolated"` (skipping `isolated` only on Windows with explicit `E_SANDBOX_UNAVAILABLE` assertion).
2. Run full gate + tests + coverage ratchet + pack + double-compile determinism:
   ```bash
   bun run gate --strict
   bun run typecheck
   bun run test
   bun run build && bun run compile
   bun run verify:pack
   ```
   Verify two consecutive `build && compile` runs match SHA-256 byte-for-byte, `dist/capcli < 160 MiB`, `git status --porcelain` clean.

---

## Spawn Order Summary
1. Fire `WO-01` + `WO-02` together.
2. Fire `WO-03`.
3. Fire `WO-04` + `WO-05` + `WO-06` + `WO-07a` together.
4. Fire `WO-07b` + `WO-07c` together.
5. Fire `WO-08` + `WO-09` + `WO-10` + `WO-11` together.
6. Fire `WO-12` + `WO-13` together, then close with `WO-14`.

*(Note: verify `packages/*/tsconfig.json` compiles cleanly with zero hardcoded `node_modules/` paths before launching `WO-14`; if `@dyffr/*` isn't workspace-linked under `bun`, fix workspace declaration in root `package.json`—never restore relative `../../node_modules` hacks.)*
