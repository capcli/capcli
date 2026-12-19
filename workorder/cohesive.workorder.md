# — Standalone Parallel Rewrite Order (4 Agents)

## 1. System Context & Layering Rules
Monorepo package DAG (strictly acyclic — never invert):
- `@capcli/contracts` → (no deps) — module-augmentation type targets (`CellMessages`, `TopicMessages`, `IoOperations`, `Views`).
- `@capcli/protocol` → (no deps; `lib: ["ES2022"]`, `types: []`) — pure types, constants, errors, grammar, validators, specs. Zero Node/Bun/DOM APIs.
- `@capcli/sdk` → `@capcli/contracts`, `@capcli/protocol` — cell/resource/scenario/schema DSL, JCS, worker entrypoint.
- `@capcli/engine` → `@capcli/protocol`, `@capcli/sdk` — SQLite store & pool, signal admission/dispatch, IO outbox, mirror/S3, webhooks, privacy, blobs, dry-run, worker spawn, shared runtime adapters.
- `@capcli/governance` → `@capcli/protocol`, `@capcli/engine`, `@capcli/sdk` — AST/purity linter, TS typecheck host, SQL view prover, OpenAPI sync, bundle builder, determinism/scenario runner, diff/apply cutover, thrash.
- `@capcli/surface` → `@capcli/protocol`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk` — `@dyffr` transport adapter, projections, sync cache, daemon lifecycle, RPC server, verbs, `SKILL.md`.
- `@capcli/cli` → `@capcli/protocol`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk`, `@capcli/surface` — CLI flags, init/scaffold, RPC client, formatting, MCP/CLI entrypoints.

File suffix convention:
- `*.core.ts`: **100% pure**. ZERO `node:*`, `Bun.*`, `Buffer`, `process.*`, `Date.now()`, `crypto.*`, fs, network, or mutable module state. Inject `sha256`, `hmac`, `nowMs`, `newUuid`, `log`.
- `*.adapter.ts`: I/O boundary (SQLite, fs, network, subprocess, clock, crypto, env, stderr).
- `*.wire.ts`: Thin orchestration gluing `.core.ts` and `.adapter.ts`. No ceremonial 1-line alias barrels.

---

## 2. Non-Negotiable Code Standards (All 4 Agents)
1. **Day-1 canonical code.** Delete broken tables, dead columns, fake parameters, aliases, and legacy paths outright. Zero backward compatibility, zero shims, zero TODOs, zero apologetic comments.
2. **TypeScript hard bans:**
   - Zero `any`.
   - Zero `unknown` type annotations (`: unknown`, `Record<string, unknown>`, `Array<unknown>`, `catch (err: unknown)`). Narrow with `typeof`, `instanceof`, `Array.isArray`, `Object.hasOwn`, generic `db.query<SqlRow, SqlParams>()`, and type predicates. (In `strict: true`, bare `catch (err)` without annotation is allowed; narrow via `err instanceof Error`.)
   - Zero type assertions (`as T`, `as unknown as T`, `as never`, `<T>x`, non-null `!`). Literal `as const` allowed only for literal tuple inference.
3. **Zero raw `in` lookups** on dynamic objects/registries/maps (`k in obj` matches prototype keys like `toString`, `constructor`, `__proto__`). Always use `Object.hasOwn(obj, k)`, `Map`, or `Set`.
4. **Single source of truth.** Never duplicate enums, regexes, limits, headers, status strings, validators, file writers, stream readers, redirect loops, URL parsers, dot-path walkers, or SQL tables outside their designated owner below.
5. **Strict file ownership.** Edit/create/delete ONLY inside your assigned package paths. Do not touch another agent's packages. Code strictly against Section 3.
6. **Exit gate for every owned package:** `tsc -p tsconfig.json --noEmit` exits 0 and `bun test` exits 0.

---

## 3. Frozen Cross-Agent Contract (Exact Names & Signatures)

### A. `@capcli/protocol` (Owned by Agent 1; consumed by Agents 2, 3, 4)
- **Removed dead fields:**
  - Remove `PermitAuthContext.peerUid` (Unix socket peer UID is unimplemented in `Bun.listen` and dead everywhere).
  - Remove `PrefetchBindingSpec.bind_expr` (never populated or read).
  - Remove `WebhookIngressInput.sourceIp` (read from spoofable `x-forwarded-for` and never read).
- **Added types:**
  - `export type ClockFn = () => number;`
  - `export type UuidFn = () => string;`
  - `export type HashFn = (data: string) => string;`
  - `export type HmacFn = (key: string, message: string) => string;`
  - `export type LogFn = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;`
  - `export type LookupResult<T> = { readonly found: true; readonly value: T } | { readonly found: false };`
  - `export type SqlScalar = string | number | bigint | Uint8Array | null;`
  - `export interface ObservedTransition { readonly msg: string; readonly from_status: string | null; readonly to_status: string; readonly count: number; }`
  - `export interface SafeRetireMetrics { readonly queuedSignalsByCell: Readonly<Record<string, number>>; readonly pendingIoByCell: Readonly<Record<string, number>>; }`
  - Add `readonly target_cell?: string | null | undefined;` to `SignalRecord` (identifies subscribing cell for fanned-out `topic.*` signals without mangling `signal.target`).
  - Add `readonly requires_approval?: boolean | undefined;` to `VerifyStageResult` (so `surface_golden` never fakes clean `ok: true` when golden drift diagnostics exist).
  - Add `export interface FullCutoverCommitInput`:
    ```ts
    export interface FullCutoverCommitInput {
      readonly bundle: AppliedBundleInput;
      readonly expectedBaseSha: string | null;
      readonly cellUpgrades: readonly CellStateUpgrade[];
      readonly signalUpgrades: readonly SignalPayloadUpgrade[];
      readonly cellIndexes: Readonly<Record<string, readonly (string | readonly string[])[]>>;
      readonly approvePendingId?: string | undefined;
      readonly nowMs: number;
    }
    ```
    (Move `CellStateUpgrade` and `SignalPayloadUpgrade` into `@capcli/protocol/src/engine.types.ts`.)
- **Canonical constants & enums:**
  - `SYSTEM_MANIFEST_VERSION = "1"` (matches `FROZEN_LIMITS.PROTOCOL_VERSION = 1`).
  - `AWAITING_APPROVAL_STATUS = "awaiting_approval"`.
  - `ARCHIVE_LIMITS = { readonly MAX_FILES: 1_024; readonly MAX_BYTES: 8_388_608; readonly SKIP_DIRS: ReadonlySet<string> }` (`.capcli`, `.git`, `node_modules`).
  - `TRANSPORT_HEADERS = { readonly TTY: "x-capcli-tty"; readonly EXPLICIT_FORMAT: "x-capcli-explicit-format"; readonly SCOPE: "x-capcli-scope"; readonly INTENT: "x-capcli-intent"; readonly CORR: "x-capcli-corr"; readonly PICK: "x-capcli-pick"; readonly OUT: "x-capcli-out"; readonly DRY_RUN: "x-capcli-dry_run"; readonly CONFIRM: "x-capcli-confirm"; readonly ENV: "x-capcli-env"; readonly QUIET: "x-capcli-quiet"; readonly NO_COLOR: "x-capcli-no_color"; readonly SESSION: "x-capcli-session" }`.
  - `RUNTIME_ENVS`, `TOPOLOGY_MODES`, `ARCHIVE_MODES`, `SIM_MODES`, `CHANGE_CLASSES`, `PENDING_APPLY_STATUSES`, `TAINT_VALUES`, `PRINCIPALS`, `EFFECT_KINDS`, `ON_MAX_ATTEMPTS_MODES`, `HTTP_METHODS`, `AUTH_TYPES`, `DELIVERY_MODES`, `WEBHOOK_SCHEMES`, `SIGNAL_STATUSES`, `IO_OUTBOX_STATUSES`, `CELL_STATUSES`, `DIAGNOSTIC_CODES`.
  - `STARTER_CONTRACTS_DTS: string` (uses `declare module "@capcli/contracts" { ... }`, identical shape to `emitContractsDtsCore`).
  - `DYFFR_FLAG_SPECS: readonly CliFlagSpec[]` (covers `--format`, `--since`, `--have`, `--repair`, `--fields`, `--budget`, `--after`, `--if-state`; unified source for CLI, transport schema, and validation).
  - `buildHelpText(verb?: CapcliVerb): string`.
- **Canonical pure helpers:**
  - `hasOwn(obj: object, key: PropertyKey): boolean`
  - `cmpLex(a: string, b: string): number`
  - `isPlainObject(value: object | string | number | boolean | bigint | symbol | null | undefined): value is Readonly<Record<string, JcsValue>>`
  - `stripUndefined<T extends object>(obj: T): JcsObject`
  - `extractErrCode(err: Error | object | string | number | boolean | null | undefined): string | undefined`
  - `assertEntityId(value: string, label: string): string` (`/^[A-Za-z0-9_-]{1,64}$/`)
  - `assertFieldPath(value: string, label: string): string` (`/^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/`)
  - `assertSha256Hex(digest: string, culprit?: Culprit): string` (64 lowercase hex)
  - `assertBundleSha64(digest: string, culprit?: Culprit): string` (full 64 lowercase hex — no 12-char prefix matching)
  - `assertSafeRelativePath(rawPath: string): string`
  - `getDotPath(root: JcsValue, pathExpr: string): LookupResult<JcsValue>` (blocks `__proto__`, `constructor`, `prototype`; enforces `hasOwn`)
  - `parseBindAddrCore(rawAddr: string, opts?: { readonly allowZeroPort?: boolean }): { readonly hostname: string; readonly port: number; readonly path: string }`
  - `isBlockedIpCore(rawIp: string): boolean` (blocks `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224+/4`, `::`, `::1`, `fc/fd`, `fe80/10`, `ff/8`, `::ffff:*`, `::a.b.c.d` hex-compat; **explicitly rejects octal/hex/shortened integer IPv4 like `0177.0.0.1`, `2130706433`, `0x7f000001`**)
  - `assertSafeEgressUrlCore(urlStr: string, opts: { readonly httpsOnly: boolean; readonly egressHosts?: readonly string[] }): URL` (rejects userinfo, `.localhost`/`.local`/`.internal`, blocked IPs, non-allowlisted hosts)
  - `parseSystemManifestCore(rawJson: string | null): SystemManifest` (strict, fail-closed, validates RFC MIME regex and `1..MAX_RPC_BYTES`)
  - `parseRootConfigCore(rawJson: string | null): CapcliRootConfig | null` (single `.capcli-root` parser)
  - `normalizeArchiveEntriesCore(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive`
  - `validateResourceSpecCore(resource: ResourceSpec): void` (single validator for SDK builder + governance: `auth.type`, `webhook.scheme`, CRLF headers, `..`/`//`/`://` paths, `idempotencyHeader` for idempotent `POST`/`PATCH`, `MAX_OPENAPI_OPS`, `scopeKey` XOR `scopeKeyFrom`, declared `vault_refs`)
  - `toPrefetchedViewsMap(prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined): Readonly<Record<string, TurnViewData>>`
  - `resolveCellPartitionKey(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string` (returns `"_stateless"` for stateless, `"_singleton"` for singleton, validated key for partitioned; throws if partitioned key missing/invalid)
  - `extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined`
  - `parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined }`
  - `parseSignalTarget(target: string): ParsedSignalTarget`
  - `parseTargetPrefix(target: string, knownMessages?: ReadonlySet<string>): ParsedSignalTarget` (fixes `order:1.2` ambiguity: when `:` is present and tail after last `.` is not in `knownMessages`, parse entire suffix after `:` as `partitionKey` with `msgName: ""`)
  - `concatBytes(chunks: readonly Uint8Array[]): Uint8Array`
  - `stripBearerPrefix(header: string | undefined): string | undefined`
  - `decode`: `reqStr`, `optStr`, `reqNonEmptyStr`, `reqNum`, `optNum`, `reqPosInt`, `reqNonNegInt`, `reqBool`, `reqStrArr`, `reqEnum`, `reqPlainObj` (zero `unknown`, zero `as`)
- **Embedded SDK worktree layout (frozen across Agents 3 & 4):**
  - `<worktree>/sdk/index.d.ts` (from `@capcli/sdk`)
  - `<worktree>/protocol/index.d.ts` (from `@capcli/protocol`)
  - `<worktree>/contracts.d.ts` (from `@capcli/contracts` or active bundle)
  - Generated `tsconfig.json` `paths` map `@capcli/sdk`, `@capcli/protocol`, `@capcli/contracts` directly to those three paths.

### B. `@capcli/sdk` (Owned by Agent 1; consumed by Agents 2, 3, 4)
- Pure `.core.ts` exports (ZERO `node:crypto` imports): `parseJcsCore`, `canonicalizeJcsCore`, `assertStrictJcsCore`, `isJcsObjectValueCore`, `deriveTurnUuidCore(permitId, signalId, opSeq, sha256)`.
- Node crypto adapters stay strictly in `crypto.adapter.ts` / `dsl.wire.ts`.

### C. `@capcli/engine` (Owned by Agent 2; consumed by Agents 3, 4)
- **Shared runtime adapters (Agents 3 & 4 MUST reuse — zero local copies):**
  - `sha256HexAdapter`, `sha256BytesAdapter`, `hmacSha256HexAdapter`, `hmacSha256BytesAdapter`, `timingSafeEqBufAdapter`, `encodeBase64Adapter`, `decodeBase64Adapter`
  - `nowMsAdapter`, `newUuidAdapter`, `sleepMsAdapter`, `utf8ByteLengthAdapter`
  - `readCappedStreamAdapter(stream: ReadableStream<Uint8Array> | null, maxBytes: number, label: string, onOverflow?: () => void): Promise<Uint8Array>`
  - `fetchWithHardenedRedirectsAdapter(req: { readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string; readonly httpsOnly: boolean; readonly egressHosts?: readonly string[]; readonly maxBytes: number; readonly timeoutMs: number; readonly maxRedirects?: number }): Promise<HttpTransportResponse>`
  - `writeFileAtomicAdapter(filePath: string, bytes: Uint8Array, opts?: { readonly mode?: number; readonly dirMode?: number }): void`
  - `writeConfinedFileAdapter(rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: { readonly mode?: number }): void`
  - `readConfinedBytesAdapter(rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array`
  - `walkSafeDirAdapter(rootDir: string, opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number }): readonly SourceArchiveEntry[]`
  - `readOptionalFileTextAdapter(filePath: string): string | null`
  - `readFileBytesAdapter(filePath: string, maxBytes?: number): Uint8Array`
  - `fileExistsAdapter(filePath: string): boolean`
  - `withEngineDb<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: Database) => T): T` (pool-backed; ONLY `@capcli/engine` opens `capcli.db`)
- **Engine-owned governance, scenario & projection SQL ports:**
  - `countPendingAppliesForRoot(store, rootId): number`
  - `insertPendingApply(store, row, nowMs): PendingApplyRow` (bumps `runtime_meta.write_seq`)
  - `listPendingApplies(store, status?): readonly PendingApplyRow[]`
  - `updatePendingApplyStatus(store, pendingId, status, nowMs): PendingApplyRow` (bumps `write_seq`)
  - `countAffectedCells(store, cellIds): number`
  - `countLiveCellsByType(store, cellIds): Readonly<Record<string, number>>`
  - `recordDenialAndCount(store, permitId, target, errorCode, nowMs): number` (writes canonical `denial_events`, bumps `write_seq`)
  - `penalizePermit(store, permitId, penaltyUnits, pausedUntil, nowMs): void` (bumps `write_seq`)
  - `readSafeRetireMetrics(store): SafeRetireMetrics`
  - `setCutoverLocked(store, locked: boolean, nowMs: number): void` (writes `runtime_meta.cutover_locked`)
  - `readLeasedTurnCount(store): number`
  - `expireStaleSignals(store, nowMs): number`
  - `commitCutoverFullAtomic(store, input: FullCutoverCommitInput): void`
  - `readCellJsonState(store, cellType, scopeKey, partitionKey): JcsObject | null`
  - `claimPendingScenarioOutbox(store, holdKeys: ReadonlySet<string>): readonly IoOutboxRow[]`
  - `settleScenarioOutboxItem(store, outboxId: string, status: "done" | "failed" | "ambiguous", reply: IoReply | null, nowMs: number): void`
  - `readCommittedTransitionCounts(store, cellType, scopeKey): readonly ObservedTransition[]` (SQL `GROUP BY` — never fetches all journal rows)
  - `readCellSummaryByType(store, cellType, scopeKey): LiveCellSummary` (single-cell SQL query)
  - `grantPermitFromGrantor(store, grantorPermitId: string, input: PermitGrantInput, nowMs: number): PermitGrantResult` (atomically debits non-root grantor `turn_budget` inside `IMMEDIATE` txn)
  - `reloadVaultCache(vaultRefs: readonly VaultRef[], stateDir: string): number` (clears vault cache + verifies every ref resolves)
  - `redactSecrets(value: JcsValue, schema: SchemaNode): JcsValue` (non-null `SchemaNode` required)
  - `synthesizePii(value: JcsValue, schema: SchemaNode, seed: string): JcsValue` (non-null `SchemaNode` required)

---

## 4. Agent Assignments

### AGENT 1 — `@capcli/protocol` + `@capcli/contracts` + `@capcli/sdk`
**Owned paths:** `packages/protocol/**`, `packages/contracts/**`, `packages/sdk/**`.

**Known problems you must fix:**
1. **`packages/protocol/src/constants.wire.ts` is a junk drawer** mixing errors, limits, bearer auth, path sanitization, byte concat, target parsing, and partition extraction while carrying a `.wire.ts` suffix. **Delete it** and split into pure modules: `errors.core.ts`, `limits.core.ts`, `enums.core.ts`, `decode.core.ts`, `validators.core.ts`, `dot-path.core.ts`, `ssrf.core.ts`, `url.core.ts`, `grammar.core.ts`, `auth-header.core.ts`, `manifest.core.ts`, `archive.core.ts`, `bytes.core.ts`, `contracts-starter.core.ts`.
2. **`parseTargetPrefix` misparses dotted partition keys.** Currently `if (dot > 0 && dot < target.length - 1) return parseSignalTarget(target);` turns `"order:1.2"` into `{ kind: "cell", cellId: "order", partitionKey: "1", msgName: "2" }`. Fix with optional `knownMessages?: ReadonlySet<string>` per Section 3A.
3. **SSRF logic forked and broken.** `engine/io.core.ts` allowed `http:` and missed RFC1918/TEST-NET/bench blocks; `governance/openapi.core.ts` blocked more ranges; **both** parsed `"0177.0.0.1"` via `Number("0177") === 177` (octal bypass). Put the single hardened `isBlockedIpCore` + `assertSafeEgressUrlCore` in `ssrf.core.ts`.
4. **Dot-path traversal forked ×4 with prototype holes.** Two callers omitted `Object.hasOwn` and `__proto__` checks. Implement canonical `getDotPath` returning `LookupResult<JcsValue>` so missing keys are distinguishable from `null`.
5. **7 competing ID/SHA regexes, 4 `cmpStr`/`cmpLex` copies, 3 `errCode` helpers, 2 `isPlain` helpers, 5 duplicated enum tables, 2 diverging `system.manifest` parsers, 3 `.capcli-root` parsers, 2 `ResourceSpec` validators.** Implement the single canonical owner for every pure helper listed in Section 3A.
6. **Command specs drift (`packages/protocol/src/commands.wire.ts`).** `--turn-budget` specifies `min: 0` even though permit grant requires `>= 1` (set `min: 1`). Unused `positionalKeys` (`["target", "arg"]`) remain on `up`, `down`, `mcp`, `status`. `--format`/`--since`/`--have`/`--repair`/`--fields`/`--budget`/`--after`/`--if-state` live outside `CLI_FLAG_SPECS` even though transport schemas emit `additionalProperties: false`. Magic headers `x-capcli-tty` and `x-capcli-explicit-format` aren't in constants. `--help` has no text generator. Fix all of these and export `DYFFR_FLAG_SPECS`, `TRANSPORT_HEADERS`, and `buildHelpText`.
7. **Dead contract fields:** Remove `PermitAuthContext.peerUid`, `PrefetchBindingSpec.bind_expr`, `WebhookIngressInput.sourceIp`. Add `SignalRecord.target_cell`, `VerifyStageResult.requires_approval`, `ObservedTransition`, `SafeRetireMetrics`, `CellStateUpgrade`, `SignalPayloadUpgrade`, `FullCutoverCommitInput`, and `ClockFn`/`UuidFn`/`HashFn`/`HmacFn`/`LogFn`.
8. **`packages/contracts/src/contracts.types.ts` vs generated `.d.ts` mismatch:** Export `STARTER_CONTRACTS_DTS` using `declare module "@capcli/contracts" { ... }` matching codegen; keep `packages/contracts/test/contracts.test.ts` green.
9. **`packages/sdk/src/cell.core.ts` is a 500-line god-file with runtime bugs:**
   - `flattenEffects` executes `"then" in raw` before verifying `typeof raw === "object" && raw !== null`, crashing with `TypeError` on primitive return values.
   - `buildModule` never validates `fixture.schemaVer <= schema_ver`.
   - Local `TAINT_SET`, `EFFECT_KINDS`, `MAX_ATTEMPTS_MODES`, `reqObj`/`reqStr`/`reqNum`, `once`, `fail`, `ENTITY_ID_RE` duplicate protocol.
   - Split into `cell-builder.core.ts`, `cell-runtime.core.ts`, `effects.core.ts`, `upcast.core.ts`.
10. **SDK duplication & crypto leak:**
    - `jcs.core.ts`: `canonicalizeEnvelopeCore` is an identical alias for `canonicalizeJcsCore` — delete it; reuse `isPlainObject`, `cmpLex`, `hasOwn`.
    - `hmac.core.ts`: reuse protocol `assertSha256Hex`.
    - `resource.core.ts`: reuse protocol enums, `decode`, and `validateResourceSpecCore`.
    - `schema.core.ts`: reuse protocol `assertEntityId` and `decode`.
    - `stdio.adapter.ts`: `writeStdoutLineAdapter` spins with blocking `Atomics.wait(BACKOFF, 0, 0, 1)` on `EAGAIN` — replace with non-blocking/async write.
    - Keep `node:crypto` strictly inside `crypto.adapter.ts` / `dsl.wire.ts` so `.core.ts` imports in `engine`/`governance` stay pure.
11. **Tests (`packages/protocol/test/protocol.test.ts`):** Cover `parseTargetPrefix("order:1.2")`, `isBlockedIpCore("0177.0.0.1")`, `getDotPath` `__proto__`/`constructor` + missing vs `null`, `assertBundleSha64` rejecting 12-char SHAs, `parseSystemManifestCore` fail-closed, `parseRootConfigCore`, `validateResourceSpecCore`, and `buildHelpText`.

---

### AGENT 2 — `@capcli/engine`
**Owned paths:** `packages/engine/**`.

**Known problems you must fix:**
1. **Shared runtime adapters (create once, export for Agents 3 & 4):**
   - `crypto.adapter.ts`: SHA-256 hex/bytes, HMAC-SHA256 hex/bytes, `timingSafeEqBufAdapter`, `encodeBase64Adapter`, `decodeBase64Adapter`.
   - `runtime.adapter.ts`: `nowMsAdapter`, `newUuidAdapter`, `sleepMsAdapter`, `utf8ByteLengthAdapter`, structured `LogFn` (kill raw `process.stderr.write` in `dispatch.wire.ts` and `store.wire.ts`).
   - `stream.adapter.ts`: single `readCappedStreamAdapter` (replaces 5 copy-pasted stream readers across the repo).
   - `fs-safe.adapter.ts`: single `writeFileAtomicAdapter` (`O_EXCL|O_NOFOLLOW`, `fsync` file + dir, refuses non-regular overwrite), `writeConfinedFileAdapter`, `readConfinedBytesAdapter`, `walkSafeDirAdapter`, `readOptionalFileTextAdapter`, `readFileBytesAdapter`, `fileExistsAdapter`.
   - Split `fs-vault.adapter.ts` into `vault.adapter.ts` (real mtime/TTL cache + `reloadVaultCache` so webhooks stop statting disk per POST), `bundle-archive.adapter.ts`, `wal-file.adapter.ts`, `isolation.adapter.ts`.
   - Delete `store.wire.ts` and `data-lifecycle.wire.ts` ceremonial 1-line pass-through clutter where functions carry zero policy; re-export cleanly from `index.ts`.
2. **SQLite monoliths & schema/pool bugs:**
   - Currently `sqlite-store.adapter.ts`, `sqlite-ops.adapter.ts`, and `sqlite-read.adapter.ts` duplicate `optSqlNum`, `decodePermitRow`/`decodePermit` (and `decodePermit` skips `principal`/`taint` validation!), `decodeCellRow`/`decodeCell`, and `decodeJournalRow`/`decodeJournal`. Meanwhile `governance` and `scenarios` bypass `POOLS` with raw `new Database(store.dbPath)`.
   - Split into: `sqlite-row.core.ts` (single canonical row decoders using `db.query<SqlRow, SqlParams>()`, zero `unknown`/`as`), `sqlite-pool.adapter.ts` (`withEngineDb`), `sqlite-signals.adapter.ts`, `sqlite-outbox.adapter.ts`, `sqlite-governance.adapter.ts`, `sqlite-blobs.adapter.ts`, `sqlite-queries.adapter.ts`, `sqlite-backup.adapter.ts`. Delete `sqlite-store.adapter.ts`, `sqlite-ops.adapter.ts`, `sqlite-read.adapter.ts`.
   - **Dead tables & columns:** Delete `dedup_keys` (written & swept, never queried) and `signals.reply_to` (written, never read).
   - **Cutover lock mismatch:** Governance previously wrote a nonexistent-to-engine `cutover_fence` table while `claimNextSignalsAdapter` checked `runtime_meta.cutover_locked`. Own `setCutoverLocked` writing `runtime_meta.cutover_locked` AND `commitCutoverFullAtomic` (base CAS + `applied_bundles` + cell upcasts + signal upcasts verifying `schema_ver` and `res.changes` + `reconcileCellIndexes` + `expireStaleSignals` + optional `pending_applies` `"approved"` + `write_seq` bump in ONE `IMMEDIATE` txn).
   - **Denial table mismatch:** Own `denial_events` exclusively via `recordDenialAndCount` (bump `write_seq`).
   - **Missing `write_seq` bumps:** Bump `runtime_meta.write_seq` on every mutation to `pending_applies`, `permits`, and `denial_events` (so surface sync cache doesn't need to special-case `pending_applies`).
   - **Add `signals.target_cell TEXT`** for canonical topic fan-out.
   - **Fix `io_outbox.created_at`** (no silent `DEFAULT 0`).
   - **Fix `repairQuarantinedCellAdapter` SQL `LIKE` bug:** Previously `target LIKE '${cellType}:${partitionKey}.%'` let keys containing `_` or `%` cancel DLQ signals in neighboring partitions. Use exact prefix range (`target >= ? AND target < ?`) or escaped `ESCAPE '\\'`.
   - **Fix `vacuumBackupAdapter` / raw SQL interpolation:** Validate `destDir` & filename safely; replace `${col}` in `cancelMatches` with exhaustive `switch`; validate cell IDs & index field paths via protocol `assertEntityId` / `assertFieldPath`.
3. **Runtime correctness & security bugs:**
   - **Admission TOCTOU (`admission.wire.ts`):** `readAdmissionRowsAdapter` ran outside `insertAdmittedSignalAdapter`'s txn, then `insertAdmittedSignalAdapter` re-queried `permits`. Move ALL reads + checks + insert + `write_seq` bump into ONE `IMMEDIATE` txn. Also guard `parseTargetPrefix(input.target)` in the denied-journal catch path so malformed targets never throw and mask the real error.
   - **Topic pub/sub broken (`dispatch.core.ts`):** `planTurnCommitCore` rewrote `topic.order.created` to `${cid}.order.created` (fails `ID_RE`!), and `buildClaimedTurnContextCore` checked `cell?.subscribes[signal.target]` where `cell` was always `undefined` for `kind === "topic"`. Keep `target: "topic.order.created"`, set `target_cell: cid`, look up `subSpec` from `reg.cells[sig.target_cell]?.subscribes[sig.target]`.
   - **Quarantined/paused cells keep executing (`sqlite-signals.adapter.ts:claimNextSignalsAdapter`):** Filter out signals whose target cell row has `status IN ('quarantined', 'paused', 'retired')`.
   - **Fail-open cell rights (`dispatch.core.ts:assertSignalEffectsAllowedCore`):** Remove `if (requiredRights.length > 0 && ...)`. Empty `required_rights` denies ALL `Send` and `Io`.
   - **Dead `turnBudgetCeiling` & `prefetchDefs` (`dispatch.core.ts`):** Hardcoded `null` and `[]`. Wire actual `cell.limits.turn_budget_ceiling` and `cell.prefetch` / `msg.prefetch` bindings.
   - **Hardcoded child signal `schema_ver: 1` & random IDs (`dispatch.core.ts` + `dispatch.wire.ts`):** Look up target cell's real `schema_ver`. Replace random `derivedIds` (`newEngineUuidAdapter()`) and colliding `idx * 1000 + sIdx` with deterministic `deriveTurnUuid` hashing `[permitId, signalId, idx, sIdx]`.
   - **Ignored `limits.max_attempts` (`dispatch.core.ts:planTurnFaultCore`):** Thread injected `limits.max_attempts` (never read `DEFAULT_SYSTEM_LIMITS.max_attempts`).
   - **Unrefunded budget & undebited `rootBudget` (`dispatch.wire.ts`):** Refund pre-debited budget on `engine_fault` (`budget_spent: 0`). Atomically debit `root_id` permit alongside `permit_id` when `root_id !== permit_id`.
   - **Over-broad vault resolution (`admission.wire.ts`, `dispatch.wire.ts`, `dry-run.wire.ts`):** Stop resolving `allVaultRefs(registry)` on every turn/admission/dry-run. Resolve ONLY secrets referenced by the active target resource or actual `Io` effects.
   - **Unredacted secrets in journal (`dispatch.core.ts:planTurnCommitCore`):** Redact `state_diff_json.after`, `effects_json` (Mutate/Send/Io via target schemas), and `prefetched_json` (stop hardcoding `null`). Preserve `failEffect.terminal_reason`.
   - **Inconsistent secret-leak policy (`dispatch.wire.ts` vs `io.wire.ts`):** Unify leak handling into one shared helper (revoke permit + fail terminal + pause dispatch policy).
   - **Stranded `io_outbox` `in_flight` rows (`io.wire.ts:executeIoRealCall`):** Throws from `resolveVaultSecrets`, `buildIoRequestHeadersCore`, `assertNoVaultLeakCore`, URL resolution, and response schema mismatch exited without calling `markIoOutboxResultAdapter`. Wrap so every failure marks terminal `failed` + emits reply. Delete redundant `assertSafeEgressHostCore` double-call before `executeHardenedFetchAdapter`.
   - **Self-counting IO quota (`sqlite-outbox.adapter.ts:readIoOutboxItemAdapter`):** Exclude current `outboxId` from `minCount`/`monthCount` so `callsPerMin: 1` actually works.
   - **Redirect SSRF bypass (`http.adapter.ts:executeHardenedFetchAdapter`):** Re-check protocol, `assertSafeEgressUrlCore` (including `egressHosts` allowlist!), and DNS on EVERY redirect hop; strip `authorization` and `x-signature` cross-origin. Reuse protocol `parseBindAddrCore` and `readCappedStreamAdapter`.
   - **Clock injection broken:** Remove ALL hardcoded `Date.now()` from SQLite and HTTP adapters; require `nowMs` passed from `.wire.ts` via `ClockFn`.
   - **Journal archive deletes hot rows (`data-lifecycle`):** Delete exact archived `seq` IDs (`DELETE FROM journal WHERE seq IN (...)`), NEVER `WHERE seq <= maxSeq`.
   - **Blobs never GC'd (`sqlite-blobs.adapter.ts`):** `putBlobAdapter` added a permanent `"upload"` ref and `detachBlobRefs` was never called. Require proper ref attachment and detach refs when cells delete / signals reach terminal state so orphan GC actually works. Remove unused `_strictIsolation`.
   - **Stage IO probe skips journal row (`sqlite-outbox.adapter.ts`):** Write a journal entry when staging an IO probe. Also journal expired lease reclaims.
   - **Mirror / S3 bugs (`mirror.core.ts`, `mirror.wire.ts`, `s3.adapter.ts`):**
     - `shipWalChunks` uploaded raw uncompressed WAL bytes under `.wal.zst`. Actually zstd-compress on upload and zstd-decompress in `claimMirrorOnBoot`.
     - Unlink stale `${dbPath}-wal` / `${dbPath}-shm` before restoring base DB.
     - Fail closed on missing `etag` in `refreshMirrorHeartbeat` and `pushRestoredMirrorSnapshot`.
     - Remove double `signS3RequestCore` calls (sign once inside `s3.adapter.ts`).
     - XML-unescape `NextContinuationToken` in `s3ListKeysAdapter`.
     - Delete orphan uploaded base object if checkpoint `refreshMirrorHeartbeat` fails fenced.
   - **Webhook bugs (`webhook.core.ts`, `webhook.wire.ts`):** Case-insensitive `hmac_sha256` hex compare (decode bytes + `timingSafeEqual`). Parse webhook JSON allowing `-0` normalized to `0` (don't reject valid external payloads). Use cached `vault.adapter.ts` reads instead of disk stat per POST. Extract `formatMetricsPrometheusCore` to `metrics.core.ts`. Drop dead `sourceIp`.
   - **Dry-run bugs (`dry-run.wire.ts`):** Use protocol `resolveCellPartitionKey` when target omits `:partitionKey` (previously read `partition_key = ""`). Do not throw `validateTurnOutputEffects` when `wouldDeny` is non-empty (record code in `would_deny`). Unify `evaluateDryRunWouldDenyCore` with `assertPreTurnPermitCore` / admission rules.
   - **Worker bugs (`worker.core.ts`, `worker.adapter.ts`):** Validate `precondition.view_fence` (`view_id`, `params`, `expected_result_sha256`, `window`) with zero casts. Remove redundant `undefined` check in `decodeUpcastOutputCore`. Reuse `readCappedStreamAdapter` in `worker.adapter.ts`. Detect `maxBuffer` kills as `E_EGRESS_OVERFLOW` in `spawnBunWorkerSyncAdapter`.
   - **`resolveFenceViewSha` (`dispatch.wire.ts`):** Accept optional default-view SQL resolver (never pass `""` for missing bundle `.sql`) and apply `viewFence.window.fields`.
   - **Non-null schema requirement:** Make `redactSecrets` and `synthesizePii` require non-null `SchemaNode` so no caller can silently turn PII scrubbing into a no-op.
   - **Remove `assertTxnBudgetCore` warn-only `try/catch`:** Either enforce cleanly or report via injected `LogFn`.
   - **Pure `.core.ts`:** Remove `node:crypto` and `Buffer` imports from `mirror.core.ts`, `webhook.core.ts`, `privacy.core.ts`, `io.core.ts`, `dispatch.core.ts`, `view.core.ts`, `store.core.ts`. Inject crypto helpers from `.wire.ts`/`.adapter.ts`. Remove local enum duplicates and `peerUid`.

---

### AGENT 3 — `@capcli/governance`
**Owned paths:** `packages/governance/**`.

**Known problems you must fix:**
1. **Eliminate raw SQLite bypass.** `governance-store.adapter.ts` bypassed engine pooling, wrote dead `cutover_fence` (leaving `runtime_meta.cutover_locked` unlocked during cutover!), created duplicate `governance_denials` (ignoring `denial_events`), and never bumped `write_seq`. **Delete `governance-store.adapter.ts`.** Use Agent 2's engine store ports everywhere; ZERO `new Database(...)` in `packages/governance`.
2. **Close AST purity bypasses & split `ast-purity.core.ts`:**
   - Split into `ast-purity.core.ts`, `ast-metrics.core.ts`, `ast-rights.core.ts`, `ts-typecheck.core.ts`.
   - `runAstPurityStage` **never scanned `lib/**/*.ts`** — cells could move `eval`/`fetch`/`Bun`/`process` into `lib/` and import cleanly. Scan `lib/**/*.ts` too.
   - Block `Math["random"]()`, `Object["setPrototypeOf"]`, aliased namespaces (`const M = Math; M.random()`, `const { random } = Math`), `{ __proto__: ... }` / `{ ["__proto__"]: ... }` in object literals, and top-level mutable containers (`const cache = {}`, `new Map()`, `new Set()`, arrays).
   - Count cyclomatic complexity across ALL functions reachable in the cell module (not just inline object literal handlers).
   - Deduplicate `prefetch` tuple extraction in `ast-rights.core.ts`.
   - Remove unused `_tsTargetVersion` in `ts-typecheck.core.ts`; skip `.capcli` in directory walks.
3. **Kill host `req()` RCE & split `verify.adapter.ts`:**
   - `loadStagedExportsAdapter` ran untrusted worktree TS via `req(filePath)` directly inside the host daemon process. Replace with an **isolated Bun subprocess** (`Bun.spawnSync`, empty sanitized env, timeout, stdout capped via engine `readCappedStreamAdapter`) returning serialized descriptors.
   - Split `verify.adapter.ts` into `staging.adapter.ts`, `bundle-fs.adapter.ts`, `bundler.adapter.ts`, `ts-lib-cache.adapter.ts` (cache `typescript/lib/lib*.d.ts` once instead of reloading every verify), and `registry-mapper.core.ts` (move pure `toRegistryCell` out of adapter).
   - Validate nested paths under `cells/`/`resources/`/`scenarios/` immediately via protocol `assertEntityId` (don't defer to `SAFE_LABEL_RE` inside bundler).
   - Delete lenient local `parseSystemManifest` (silently fell back to defaults); use protocol `parseSystemManifestCore`.
   - Delete 12-char `startsWith` prefix matching in `readStagedBundleDirAdapter`; use protocol `assertBundleSha64`. Verify existing bundle dir contents/SHA in `materializeBundleDirAdapter` instead of blind `existsSync`.
   - Reuse engine `writeFileAtomicAdapter`, `walkSafeDirAdapter`, `readCappedStreamAdapter`, `fetchWithHardenedRedirectsAdapter`, `sleepMsAdapter`, `nowMsAdapter`, `sha256HexAdapter`, `sha256BytesAdapter`.
   - Match embedded SDK `PKG_ENTRY_MAP` to the flattened worktree layout in Section 3A (`.capcli/worktree/sdk/index.d.ts`, `.capcli/worktree/protocol/index.d.ts`, `.capcli/worktree/contracts.d.ts`).
4. **Fix `sql-proof.core.ts`:**
   - Sync `TABLES` with canonical engine DDL: add `pending_applies` and `io_outbox.{permit_id, leased_until, http_status, error_code, created_at}` (note `dedup_keys` and `signals.reply_to` are deleted).
   - Replace all `in` checks (`ALLOWED_FUNCS`, `cols`, `stateSchemas`) with `Object.hasOwn`.
   - Fix `isOptNullParam` to return all optional params cleanly and verify paired comparison matches that param.
   - Enforce actual expression type compatibility (reject `'a' + 'b'`, `1 AND 'x'`).
   - Record `DISTINCT` on `SelectAst`.
   - Reuse protocol `cmpLex`, `assertEntityId`, `hasOwn`.
5. **Fix & split `openapi.core.ts` + `openapi.adapter.ts`:**
   - Split into `openapi-parse.core.ts` and `resource-codegen.core.ts`.
   - Delete duplicate SSRF validator, duplicate `validateResourceSpecCore`, and duplicate `HTTP_METHODS`/`SHA256_RE`/`SAFE_ID_RE`; reuse `@capcli/protocol`.
   - Replace `!(seg in cur)` in `resolveRef` and `vars[k]` server lookup with `Object.hasOwn`.
   - Fail closed on `oneOf`/`anyOf`/`allOf`/untyped schemas (stop silently collapsing to `EMPTY_OBJ`).
   - Validate bounded Cartesian combinations of server template variables.
   - Delete duplicate redirect loop/stream reader in `openapi.adapter.ts`; call engine `fetchWithHardenedRedirectsAdapter`.
   - Ensure `resource-codegen.core.ts` emits code passing `validateResourceSpecCore`.
6. **Split `contracts.core.ts` & fix `bundle.wire.ts`:**
   - Split into `contracts-dts.core.ts`, `bundle-seed.core.ts`, `graph-checks.core.ts` (using `Object.hasOwn`). Delete duplicate `cmpStr`, `jcsStr`, `normalizeArchivePathsCore`.
   - `bundle-seed.core.ts`: hash each entry's raw bytes directly with `sha256BytesAdapter` instead of hex-encoding 8MB binary into a 16MB JCS string. Exclude non-runtime files (`SKILL.md`, `scenarios/`) from `bundle_sha256` so doc edits don't trigger cutovers.
7. **Fix `scenario-run.wire.ts`:**
   - `processOutbox` injected IO replies with `taint: "clean"` while prod injects `"untrusted"`. **Switch to `"untrusted"`.**
   - Delete hand-rolled `injectWebhook` and `dotGetRaw` (missing `Object.hasOwn`); reuse protocol `getDotPath` + engine `extractWebhookFieldsCore` / `formatWebhookTargetCore`.
   - Use engine store ports (`readCellJsonState`, `claimPendingScenarioOutbox`, `settleScenarioOutboxItem`) — zero `new Database(...)`.
8. **Fix `verify.wire.ts`, `verify-run.wire.ts`, `verify.core.ts`:**
   - Give every stage a unique name (eliminate duplicate `"compile_ast"` and `"views"` merging): `ast_purity`, `compile`, `determinism`, `resources`, `view_proof`, `view_isolation`, `snapshot`, `scenarios`, `surface_golden`.
   - Run `checkRefReachabilityCore` and `detectNearDuplicateCellsCore` before `--fast` exits (currently hidden inside `scenarios`).
   - Fix `assertViewTenantIsolationCore`: comparing `jcsStr(row)` equality falsely fails identical aggregate rows across tenants and passes vacuously on empty DBs. Validate tenant `scope_key` column explicitly and report vacuous empty-DB state.
   - `checkSafeRetireCore`: check live `cells` rows via `countLiveCellsByType` alongside queued signals and pending IO.
   - Write `contracts.d.ts` once at a single exit point (currently duplicated in 3 branches).
   - Delete duplicate `buildFixturePrefetchedViewsCore` and `resolveFixturePartitionKeyCore` (no `KEY_RE`/`-0`/`hasOwn`); reuse protocol `toPrefetchedViewsMap` and `resolveCellPartitionKey`.
   - `surface_golden`: set `ok: true, requires_approval: true` (or fail cleanly with explicit `requires_approval` semantics) — never emit diagnostics under an unqualified `ok: true`.
9. **Fix `diff.core.ts`:**
   - Memoize serialized schema/fixture fingerprints (eliminate repeated `jcsStr` in nested loops).
   - Stop marking every schema/view/webhook modification as `loosening` — distinguish additive/tightening/loosening accurately, detect transition removals/additions, and flag `state_schema` changes without a `schema_ver` bump.
   - Use `Object.hasOwn` everywhere.
10. **Fix `apply.wire.ts` & `upcast.wire.ts`:**
    - `applyBundleCutover` currently runs `reconcileCellIndexes`, `expireStaleSignalsAdapter`, and `updatePendingApplyStatusAdapter` outside `commitCutoverAtomic` (torn cutover). Pass all into Agent 2's single `commitCutoverFullAtomic`.
    - Replace `Bun.sleep(50)` with engine `sleepMsAdapter`.
    - Return `E_TXN_TIMEOUT` (not `E_QUEUE_FULL`) when `drainLeasedTurns` times out.
    - Pending apply ID uses full 64-char SHA (or deterministic UUID), not 12-char truncation.
    - Delete redundant second `assertBaseBundleCasCore`.
    - `upcast.wire.ts`: fail explicitly on `blob://` signals needing upcast instead of silently skipping them.

---

### AGENT 4 — `@capcli/surface` + `@capcli/cli`
**Owned paths:** `packages/surface/**`, `packages/cli/**`.

**Known problems you must fix:**
1. **Delete ceremonial barrels:** Delete `surface/src/surface-io.wire.ts` and `surface/src/surface-policy.wire.ts`. Import engine adapters & protocol helpers directly.
2. **Split god-files into cohesive modules:**
   - `surface/src/dyffr.core.ts` → `sync-options.core.ts`, `error-map.core.ts`, `fence-key.core.ts`.
   - `surface/src/caps-projection.core.ts` → extract generic `toJcsObjectCore` into `jcs-payload.core.ts`.
   - `surface/src/default-views.core.ts` → keep strictly SQL default views + entries; move `CAPS_VIEW_ENTRY`, `toCapsSyncEntitiesCore`, `toTurnSyncEntitiesCore` to `caps-sync.core.ts`.
   - `surface/src/views.wire.ts` → extract `auth.wire.ts` (`resolveRequestPermit` + shared `authorizePermitInspect` eliminating duplication between `permit-data.wire.ts` and `registry-projection.wire.ts`).
   - `surface/src/actions.wire.ts` → extract `emit-admit.wire.ts` (`admitAndMaybeWait`).
   - `surface/src/daemon.wire.ts` → split into `daemon-boot.wire.ts`, `daemon-loop.wire.ts`, `daemon-control.wire.ts`. Delete dead `runDownDaemon`.
   - `cli/src/stdio.adapter.ts` → split into `workspace-fs.adapter.ts`, `cli-transport.adapter.ts`, `entrypoint.adapter.ts`.
3. **Eliminate duplicated infrastructure (reuse Agents 1 & 2):**
   - `surface/src/fs.adapter.ts`: delete local `writeFileAtomic`, `walkWorktreeSafeAdapter`, `readBoundedFd`, `assertNoSymlinkBelow`, base64 helpers, `B64_RE`, `BUNDLE_SHA_RE`, `cmpLex`, `errCode`. Delegate to engine `fs-safe.adapter.ts` + `crypto.adapter.ts` + protocol `assertBundleSha64` / `normalizeArchiveEntriesCore`.
   - `cli/src/rpc-client.adapter.ts`: delete local `writeConfinedClientFileAdapter`, `invokeHttpRpc` stream reader, `errCodeOf`. Delegate to engine `writeConfinedFileAdapter` + `readCappedStreamAdapter`.
   - `surface/src/rpc-server.adapter.ts`: delete local `parseHttpBind`, `readBoundedBody`, `readUnixPeerUidAdapter` (remove `peerUid` everywhere across `surface` and `cli`!), `errCode`, and `process.umask(0o177)`. Reuse protocol `parseBindAddrCore` + engine `readCappedStreamAdapter`. Return HTTP `400`/`500` on exceptions (never HTTP `200`). Reuse `error-map.core.ts:mapTransportFailureCore` in `rpc-server.wire.ts` (delete ad-hoc `formatRpcLineError`).
   - Delete all 3 duplicate `.capcli-root` parsers (`rpc-client.wire.ts`, `surface-policy.core.ts`, `daemon.wire.ts`) — reuse protocol `parseRootConfigCore`.
   - Delete duplicate `parseSystemBlobPolicyCore` in `archive.core.ts` — reuse protocol `parseSystemManifestCore`.
   - Delete duplicate `toDryRunPrefetchedViews` in `actions.wire.ts` — reuse protocol `toPrefetchedViewsMap`.
   - Delete duplicate `resolvePayloadPath` in `dyffr.core.ts` and rewrite `pickJsonFieldCore` using protocol `getDotPath` (distinguish missing key from literal `null`!).
   - Replace every `in` lookup on dynamic objects with `Object.hasOwn` (`inspect-projection.core.ts`, `actions.wire.ts`, `default-views.core.ts`, `rpc-codec.core.ts`, `rpc-client.wire.ts`).
   - Replace hardcoded `"awaiting_approval"` with `AWAITING_APPROVAL_STATUS` and all `x-capcli-*` literals with `TRANSPORT_HEADERS`.
   - Delete `parseMcpHttpAddrCore` duplication — reuse protocol `parseBindAddrCore`.
4. **Fix surface bugs & leaks:**
   - **`dyffr.wire.ts`:** `renderTransportOutput` wrote local `clientFiles` into `process.cwd()` (bug!) and performed file writes inside a render function. Write to `deps.workspaceDir` inside a separate `persistClientOutputs` step. Move `recordDenialAndCheckThrash` out of transport error serialization into `dyffr-dispatch.wire.ts`.
   - **`dyffr-dispatch.wire.ts`:** `activeVerifies` module-global was bypassed by `verbs.wire.ts`. Move verify concurrency gate into an instance-owned counter shared across ALL verify paths. Replace bare `catch {}` around `runPostEmitSyncFrame` with explicit logged error/diagnostic. Deduplicate the `pending_applies` root-scope guard.
   - **`dyffr-sync.wire.ts`:** Route `parseToken` through `sync-cache.wire.ts` (no direct `@dyffr/viewsig` import). Delete duplicate `resolveEmitFencePayload` (reuse `actions.wire.ts` input/fixture helpers). Pass real computed `viewSha256` for caps/turns instead of `""`. Share one `hasRequestedOutFile(input)` helper across `dyffr-sync.wire.ts`, `dyffr.wire.ts`, `rpc-client.wire.ts`.
   - **`sync-cache.wire.ts` / `sync-cache.core.ts` / `sync-db.adapter.ts`:** Remove `pending_applies` from `UNCACHEABLE_FAST_VIEWS` (Agent 2 bumps `write_seq`). Write `canonicalizeJcs` instead of `JSON.stringify` so strict `parseJcs` reads never fail. Drop fake `entities: []` dummy array in `resolveBaselinePrefixHitCore`. Add file-lock / atomic rebuild protection in `openCacheDb` and remove `process.umask`. Bound & invalidate `hmacKeyCache` when files are removed.
   - **`registry-projection.wire.ts` & `inspect-projection.core.ts`:** Replace unbounded `readCommittedCellJournalRows` + JS loop with engine `readCommittedTransitionCounts`; replace full-table `readCellSummaries().find()` with `readCellSummaryByType`. Call `resolveStaticInspectTargetCore` ONCE per inspect (not twice). Fix `deriveRemedy` copy (`capcli permit secret-set <vault_ref> < secret_file`), guard `parseTargetPrefix` on malformed targets, deduplicate `E_STALE_FENCE`/`E_CAS_DRIFT`.
   - **`actions.wire.ts`:** Rewrite `resolveFixtureTarget` using protocol `parseSignalTarget` + `resolveCellPartitionKey`. Preserve `fixResolved.fixture.state` on fixture upcast (not `null`).
   - **`permit-data.wire.ts`:** Fix wrong `"--budget"` error copy in `runPermitGrantVerb` (flag is `--turn-budget`). Use engine `grantPermitFromGrantor` for non-root grantors so budgets cannot be multiplied infinitely. Make `runPermitSecretReloadVerb` call engine `reloadVaultCache` (kill fake no-op reload). Unlink server temp snapshot file in `finally` in `runDataBackupVerb` after base64-encoding for `remoteMode`.
   - **`daemon.wire.ts`:** Stop holding one global `withMirrorLock` across 100ms dispatch, S3 uploads, checkpoints, GC sweeps, and 15s HTTP outbox calls — decouple dispatch from slow I/O/mirror/GC loops. Stop spinning an empty 100ms interval in `recovery` mode. Fix `blob_put` authz: require explicit `blob:put` or `*` (NOT any `emit:*` right). Fix `reloadWebhooks` downtime: bind new server before closing old; keep old alive if new bind fails. Unify fatal-shutdown predicate between `mirrorFault()` and `onFatal`. Delete duplicate SDK materialization logic (share one helper with `cli/init.wire.ts`).
   - **`surface-verify.wire.ts`:** Check `caps` against `TOKEN_CAGE.L2_CAPS_BYTES` (600B), not `ENVELOPE_MAX_BYTES` (16KB). Remove duplicate `cell.doc`/`cell.summary` checks already enforced by governance. Create/refresh `SKILL.md` cleanly on cutover.
   - **`views.wire.ts`:** Reject workspace `views/*.sql` shadowing built-in `DefaultViewId` names. Scope `viewSqlCache` to store instance (`dbPath`/bundle), not module-global. Reuse `buildCapsSnapshot` / `readAttentionSnapshot` without duplicate counting. Check `TOKEN_CAGE.L1_STATUS_BYTES` ONCE on the rendered frame (not JSON then text).
   - **`rpc-codec.core.ts`:** Replace manual `sync` field copying with `stripUndefined`. Hoist valid-exit-codes `Set` to module scope.
   - **`surface-policy.core.ts`:** Replace `parseDurationMs` monkey-patch with one clean strict parser for `ms|s|m|h|d`. Merge overlapping `assertSyncFlagsAllowedCore` + `assertInspectFlagApplicabilityCore` cleanly.
   - **`skill.core.ts`:** Drop unused `_registry` param across callers (or generate live cell/resource table from it); align documented flags/loop/remedies with actual CLI (`--confirm`, `--intent`, `--env`, `--scope-key`, `verify`, `apply`, `permit`).
5. **Fix CLI bugs & redundancies:**
   - **`cli/src/init.wire.ts`:**
     - `runInitFromCorrVerb` called `synthesizePii(..., null, fromCorr)` — a complete no-op that leaked raw PII. Resolve target cell/message schemas from active registry and run `redactSecrets` + `synthesizePii` with non-null `SchemaNode`. Fail closed with `E_SCHEMA_DRIFT` when schema is unavailable.
     - Track & roll back ALL created files/dirs on failure (`capcli.db` + `-wal`/`-shm`, `instance.json`, `keys/root.key`, `keys/agent.key`, `public/sdk`), even when `stateDir` pre-existed.
     - `runInitSurfaceRefreshVerb`: also refresh `.capcli/worktree/contracts.d.ts` and embedded SDK files.
     - Import `STARTER_CONTRACTS_DTS` from `@capcli/protocol`.
     - Do not default `prod` agent permit to `taint: "clean"` with `view:*`.
     - Read local OpenAPI spec via engine `readConfinedBytesAdapter` (`O_NOFOLLOW` + workspace confinement).
   - **`cli/src/scaffold.core.ts`:**
     - Match generated `tsconfig.json` `paths` to flattened SDK layout in Section 3A (`./.capcli/worktree/sdk/index.d.ts`, `./.capcli/worktree/protocol/index.d.ts`, `./.capcli/worktree/contracts.d.ts`) — previously `materializeEmbeddedSdkAdapter` wrote nested `sdk/sdk/index.d.ts`!
     - Write `capcli_version: SYSTEM_MANIFEST_VERSION` (`"1"`).
     - Fix `renderScaffoldFromCorrCore` so `fixture` preserves actual effect kinds and `cell` matches captured shape cleanly.
   - **`cli/src/channel.wire.ts` & `lifecycle.wire.ts`:**
     - NEVER auto-load and send local `root.key` to a remote `CAPCLI_ENDPOINT` / non-local workspace endpoint!
     - Check `--help`/`-h` BEFORE `rejectBannedFlagsCore` and emit real help from protocol `buildHelpText(verb)` (remove stub `{ verb, help: true }` in both `channel.wire.ts` and `dyffr-dispatch.wire.ts`).
     - Resolve session ID ONCE (stop running `resolveSessionId` 3× in `channel.wire.ts`, `lifecycle.wire.ts`, `dyffr-dispatch.wire.ts`).
     - Unify `runMcpVerb` local/remote branches.
     - Fix `runUpCommand` fragile `storeOwned` flag (clean single ownership inside daemon boot) and remove `ready` JSON double-print special case.
   - **`cli/src/flags.core.ts`:**
     - Eliminate double coercion: stop letting raw header strings overwrite already-coerced `wireArgs` in `dyffr-options.core.ts`.
     - Reuse protocol `DYFFR_FLAG_SPECS` + surface `assertSyncFlagsAllowedCore` (delete partial duplicated checks and loose `Number.isFinite` `--budget` check).
   - **`cli/src/rpc-client.wire.ts`:**
     - Do NOT upload `@blob:` refs during `--dry-run` emit.
     - Do NOT special-case `data blob-put` outside transport framing/session/trace pipeline.
     - Do NOT overwrite `SKILL.md` on `verify --contracts-only` or `verify --no-surface`.
   - **`cli/src/format.core.ts`:**
     - NEVER truncate `JSON.stringify(v)` values at 120 cols in non-TTY mode (corrupts tokens/SHAs/UUIDs/IDs).
     - Remove `as never` cast in `formatSurfaceResultCore` via exhaustive `switch (result.presentation.kind)`.
     - Stop double-printing `next_command` in `formatInspectTurnCore`.

---

## 5. Integration Order & Final Verification Gate
1. Merge **Agent 1** (`@capcli/protocol`, `@capcli/contracts`, `@capcli/sdk`).
2. Merge **Agent 2** (`@capcli/engine`).
3. Merge **Agent 3** (`@capcli/governance`) and **Agent 4** (`@capcli/surface`, `@capcli/cli`) in parallel.
4. Run across workspace (all must pass with exit 0):
   - Typecheck & tests: `tsc --noEmit` in every package + `bun test`.
   - Forbidden patterns audit (inspect & confirm zero production code hits, ignoring comments/string literals):
     - `\bany\b` | `:\s*unknown\b` | `<unknown>` | `\bas\s+(?!const\b)` | `\bcutover_fence\b` | `\bgovernance_denials\b` | `\bdedup_keys\b` | `\bpeerUid\b` | `\bsourceIp\b` | `\bbind_expr\b` | `\brunDownDaemon\b`
   - Pure core audit (`packages/*/src/*.core.ts`): zero hits for `node:`, `Bun\.`, `\bBuffer\b`, `\bprocess\.`, `Date\.now`.
   - Pool audit (`packages/governance/src`, `packages/surface/src`, `packages/cli/src`): zero hits for `new Database\(` outside `packages/surface/src/sync-db.adapter.ts`.
