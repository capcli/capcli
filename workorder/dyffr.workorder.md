
# `workorder.md` — `capcli` ↔ `dyffr` Day-1 Canonical Alignment

**Repos:**
- `capcli`: `https://github.com/capcli/capcli/tree/scaffold` (target workspace)
- `dyffr`: `https://github.com/dyffr/dyffr/tree/qa` (external dependency source; **DO NOT MODIFY**)

**Directive:** Eliminate the 5 forked `@dyffr/*` packages inside `capcli`, delete all `CliEnvelope` / `--json` / exit-code translation shims and `fence-map` polyfills, and wire `packages/cli` natively to external `@dyffr/{contracts,codec,viewsig,merkle,cli,mcp}` (`dyffr#qa`). **Day-1 canonical code only — zero backward-compatibility shims, zero flag aliases, zero fallback wrappers.**

---

## 0. Frozen Cross-Worker Interface Contracts (Read-Only Before Merge)

All 4 workers build strictly against these closed contracts:

1. **Exit Codes (`@capcli/protocol` = `@dyffr/contracts` `ExitCode`):**
   `0 | 1 | 4 | 5 | 6` (`OK=0`, `ERROR=1`, `CONFLICT=4`, `GATE_TIMEOUT/SECRET_LEAK=5`, `PARKED/AMBIGUOUS=6`). Zero `2` or `3`.
2. **CLI Format Flag:** `--format <compact|json|human>` only. `--json` is deleted everywhere (no alias).
3. **Internal Verb Contract (`packages/cli/src/surface.types.ts`):**
   ```ts
   export interface VerbResult {
     readonly verb: CapcliVerb;
     readonly stateModified: boolean;
     readonly data: JcsObject;
     readonly entities?: readonly JcsObject[] | undefined;
     readonly keyField?: string | undefined;
     readonly viewColumns?: readonly RegistryViewColumn[] | undefined;
     readonly readEpoch?: number | undefined;
     readonly bundleSha?: string | undefined;
     readonly nextCommand: string;
   }
   ```
4. **Control-Plane Formatter & Flag Signatures (`packages/cli/src/flags.core.ts`, `format.core.ts`):**
   - `flags.core.ts`:
     - `rejectBannedFlagsCore(argv: readonly string[]): void`
     - `resolveEffectiveTtyCore(isTty: boolean, principal: Principal, envVars: Readonly<Record<string, string | undefined>>): boolean`
     - `extractCapcliShellArgsCore(argv: readonly string[]): { readonly passthroughArgv: readonly string[]; readonly permitToken?: string | undefined; readonly headers: Readonly<Record<string, string>>; readonly verb: CapcliVerb; readonly positional: readonly string[]; readonly options: VerbCommandOptions }`
   - `format.core.ts`:
     - `formatDiagnosticSpanCore(diagnostic: Diagnostic, measureWidth: (text: string) => number): string`
     - `formatControlFooterCore(exitCode: ExitCode, nextCmd: string, measureWidth: (text: string) => number, diagnostic?: Diagnostic): string`
     - `formatControlResultCore(result: VerbResult, measureWidth: (text: string) => number): string`
     - `assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", payloadText: string): void`
5. **Verb Dispatcher (`packages/cli/src/verbs.wire.ts`):**
   - `dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand): Promise<VerbResult>`
   - `runVerifyVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult>`
   - (`verbs.wire.ts` must NOT import `dyffr.wire.ts`, `mcp.wire.ts`, `channel.wire.ts`, or `flags.core.ts`.)
6. **Hard Gate Invariants (`scripts/gate/`, `biome.json`, `tsconfig.base.json`):**
   - Zero comments in `.ts`/`.json`/`.toml`/`.yml`/`.sh`; `<= 250` LOC/file; `<= 35` statements and `<= 12` branches per function.
   - `isolatedDeclarations: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `noPropertyAccessFromIndexSignature: true`.
   - Zero `any`, zero `as` casts (except `as const`), zero `!`, zero `unknown` outside boundary validators.
   - `*.core.ts`: zero I/O, zero module state, cannot import other `*.core.ts` or `*.wire.ts`, same-function mutation only, reachable from `index.ts` via `valueEdges`.
   - `index.ts`: pure `ExportDeclaration` barrel only, zero `export *`, zero aliases, zero direct `*.core.ts` exports.
   - Zero `@dyffr/{sdk,store*,wal,gate}` imports anywhere in `capcli`. Zero `@dyffr/*` imports in `protocol`, `sdk`, `engine`, `governance`.

---

## 1. Worker A — Specs, Workspace De-Forking & Gate

### Exclusive Write Set
- **DELETE** `packages/codec/**`
- **DELETE** `packages/dyffr-cli/**`
- **DELETE** `packages/mcp/**`
- **DELETE** `packages/merkle/**`
- **DELETE** `packages/viewsig/**`
- **EDIT** `packages/cli/package.json`
- **EDIT** `docs/capcli.architecture.md`
- **EDIT** `docs/capcli.project-structure.md`
- **EDIT** `biome.json`, `scripts/gate/types.ts` (and related gate allowlist if `scripts/gate/` is present)

### Tasks
1. **Delete internal `@dyffr/*` clones:** Remove all 5 forked packages (`codec`, `dyffr-cli`, `mcp`, `merkle`, `viewsig`) from `packages/`.
2. **Wire external `@dyffr/*` from `dyffr#qa`:** In `packages/cli/package.json`, replace the 5 `workspace:*` stubs with `@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` resolved from `https://github.com/dyffr/dyffr/tree/qa`. Do **NOT** add `@dyffr/{sdk,store*,wal,gate}`. Keep `capcliScaffold` state on the 5 real `capcli` packages untouched.
3. **Update Gate & Biome:**
   - Add `@dyffr/contracts` to allowed `@dyffr/*` dependencies for `packages/cli` in `scripts/gate/` (keep hard bans on `@dyffr/{sdk,store*,wal,gate}` and on any `@dyffr/*` in `protocol`/`sdk`/`engine`/`governance`).
   - Remove `packages/cli/src/mcp.wire.ts` from `biome.json` `noConsoleLog: "off"` override (only `channel.wire.ts` and `runner.wire.ts` retain it if needed).
4. **Targeted edits to `docs/capcli.architecture.md` (Day-1 canonical tone):**
   - **§0:** List `@dyffr/{contracts,codec,viewsig,merkle,cli,mcp}` as `packages/cli` external dependencies; retain zero `@dyffr/{sdk,store,wal,gate}` polyfill rule.
   - **§1.2 & §2.7 & §8:** Split OCC boundaries cleanly: Engine `view_fence` governs internal Cell `ctx.send(..., { precondition: { view_fence } })` (`views.<k>.fence()`) only; CLI/MCP `--if-state` / `_sync.if_state` is validated natively by `@dyffr/viewsig` (`parseToken`, `assertScopeCompatible`, `assertVisible`, CAS = `read_epoch`) in Surface, passing resolved `expected_epoch` + `scope_key` to `admitSignal` and rendering `@dyffr` divergence frames on conflict (`Exit 4`).
   - **§4.1:** Delete `CliEnvelope`, `Affordance`, `formatJsonEnvelope`, and `mapOutcomeExit`. State `packages/cli` implements real `@dyffr/contracts` `TransportApp` (`{ name, version: 1, capabilities, commands, invoke }`) driving `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp`). Universal Capcli options (`--permit`, `--scope-key`, `--intent`, `--corr`, `--env`, `--dry-run`, `--confirm`) map to `ServeCliOptions.{authHeader, headers, isTty}` in pre-dispatch; `--format <compact|json|human>` is canonical; TTY renders `renderHumanTable` (`π_render`), headless/agent renders `@dyffr` compact frames (`π_sync`), `--format json` emits `FrameJsonEnvelope` / tool JSON, errors emit `TransportErrorPayload` JSON on `stderr`, and MCP emits `McpToolCallMeta { outcome, retryable, trace_id }`. Remove JCS SHA-256 CAS claim and custom token syntax prose (`@dyffr/codec` CBOR+BLAKE3 + `@dyffr/viewsig` own wire encoding).
   - **§4.2:** Align closed `ExitCode` to `0 | 1 | 4 | 5 | 6` (`0` OK, `1` denied/verify/static/runtime error with `E_*` code in `stderr` `code`, `4` OCC/ViewSig conflict with divergence frame, `5` timeout/secret leak, `6` parked approval/missing secret/ambiguous). Remove `--json` from `UNIVERSAL_FLAGS` (12 universal flags; `--format` owned by `@dyffr/cli`).
   - **§4.4 & §4.5:** Replace `--json` with `--format json`; align `SKILL.md` wire legend with `@dyffr/codec` + `@dyffr/viewsig` syntax verbatim.
5. **Targeted edits to `docs/capcli.project-structure.md`:**
   - Add `@dyffr/contracts` to §2 `packages/cli` allowlist.
   - Update §1 & §5.5 file tree: remove `fence-map.core.ts` and `envelope.core.ts`, add `dyffr.types.ts` and `sync-cache.core.ts`, fix `docs/capcli.project-structure.md` path consistency, and update §8 gaps to reflect resolved external `@dyffr/*` layout.

---

## 2. Worker B — Protocol & Engine Boundary Alignment

### Exclusive Write Set
- **EDIT** `packages/protocol/src/wire.types.ts`
- **EDIT** `packages/protocol/src/constants.wire.ts`
- **EDIT** `packages/protocol/src/index.ts`
- **EDIT** `packages/engine/src/store.wire.ts`

### Tasks
1. **`packages/protocol/src/wire.types.ts`:**
   - Change `ExitCode` to `0 | 1 | 4 | 5 | 6`.
   - Delete `Affordance` and `CliEnvelope` (no replacement wrapper; `@dyffr/contracts` owns wire envelopes).
   - Retain `ViewFenceSpec`, `ViewFenceWindow`, `SignalPrecondition`, `Diagnostic`, `DiagnosticCode`, `DiagnosticDomain`, `Culprit`, `SourceSpan` untouched for internal Cell/Engine/Governance usage.
2. **`packages/protocol/src/constants.wire.ts`:**
   - Update `EXIT_CODES` to `{ OK: 0, ERROR: 1, CONFLICT: 4, GATE_OR_LEAK: 5, PARKED: 6 } as const`.
   - Update `DIAGNOSTIC_META` exit codes cleanly to `0 | 1 | 4 | 5 | 6`:
     - `4`: `E_STALE_FENCE`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, `E_SCOPE_DENIED`, `E_CAS_DRIFT`
     - `5`: `E_SECRET_LEAK`, `E_WORKER_TIMEOUT`
     - `6`: `E_APPROVAL_REQUIRED`, `E_MISSING_SECRET`, `E_NEEDS_INPUT`, `E_IO_AMBIGUOUS`
     - `1`: all remaining `policy.*`, `verify.*`, `store.*`, `worker.*`, `io.*`, `surface.*`, `E_ENV_MISMATCH`
   - Remove `"--json"` from `UNIVERSAL_FLAGS` (12 flags remain).
3. **`packages/protocol/src/index.ts`:**
   - Remove `Affordance` and `CliEnvelope` from type exports.
4. **`packages/engine/src/store.wire.ts`:**
   - Import `DIAGNOSTIC_META` from `@capcli/protocol` and replace hardcoded `new EngineError(2, diag)` in `createEngineError` with `new EngineError(DIAGNOSTIC_META[code][1], diag)`.
5. Verify `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, and `@capcli/governance` hold zero `@dyffr/*`, CBOR, or BLAKE3 imports.

---

## 3. Worker C — Dyffr TransportApp, Sync Cache & CLI/MCP Surface

### Exclusive Write Set
- **DELETE** `packages/cli/src/fence-map.core.ts`
- **DELETE** `packages/cli/src/envelope.core.ts`
- **CREATE** `packages/cli/src/dyffr.types.ts`
- **CREATE** `packages/cli/src/sync-cache.core.ts`
- **EDIT** `packages/cli/src/sync-cache.wire.ts`
- **EDIT** `packages/cli/src/dyffr.wire.ts`
- **EDIT** `packages/cli/src/flags.core.ts`
- **EDIT** `packages/cli/src/format.core.ts`
- **EDIT** `packages/cli/src/channel.wire.ts`
- **EDIT** `packages/cli/src/mcp.wire.ts`
- **EDIT** `packages/cli/src/index.ts`

### Tasks
1. **Delete legacy shims:** Remove `fence-map.core.ts` and `envelope.core.ts`.
2. **`dyffr.types.ts`:** Define closed types for `SurfaceSyncDbConfig`, `CachedBaselineRecord` (`scope`, `stateDigest`, `cas`, `entities`, `readEpoch`, `bundleSha`), `SyncScopeMeta`, `CapcliTransportDeps`, and `DyffrHmacConfig`.
3. **`sync-cache.core.ts` & `sync-cache.wire.ts` (`dyffr.demo.md` §4 zero-polyfill pattern):**
   - `sync-cache.core.ts`: Pure helpers compiling `EntityPolicyConfig` dynamically from `RegistryViewEntry.columns` (`field_class` → `key`/`identity`/`volatile`/`secret`/`noise`, defaulting key to `keyCol`), computing `ScopeMetadata`, invalidating stale baselines on `readEpoch` / `activeBundleSha` change.
   - `sync-cache.wire.ts`: Backed by `bun:sqlite` (`surface_sync.db`) + `.capcli/private/keys/dyffr_hmac.key` `CryptoProvider` (`{ hmac }`), calling real `@dyffr/codec` (`bindEntityPolicy`, `createCodec`, `computeScope`, `FrameResult`), `@dyffr/viewsig` (`createFieldsRegistry`, `parseToken`, `assertScopeCompatible`, `assertVisible`), and `@dyffr/merkle` (`buildMerkleTrie`, `computeAttestation`, `parseHaveAttestation`, `verifyHaveAttestation`, `extractRepairSubtree`).
   - Support full read cycle (`tryFrameUnchanged`, `--repair` subtree extraction, `--have` boolean attestation check forcing snapshot on `false`, `--fields` / `--budget` / `--after` / `--format`, and `emit --if-state` pre-flight check + divergence delta on `CAS_CONFLICT`).
4. **`dyffr.wire.ts`:**
   - Implement real `@dyffr/contracts` `TransportApp` (`{ name: "capcli", version: 1, capabilities: { baseline: true, merkle: true, wal: false, gate: false }, commands, invoke }`).
   - Register sync commands (`query`, `inspect`, `emit`) AND operational control commands (`status`, `verify`, `apply`, `permit`, `data`) in `commands: TransportCommandSpec[]` with closed `JsonSchemaObject` definitions and `argKeys`.
   - `invoke`: decode `headers` (`x-capcli-permit`, `x-capcli-scope`, `x-capcli-intent`, `x-capcli-corr`, `x-capcli-env`, `x-capcli-dry-run`, `x-capcli-confirm`), run `sync-cache.wire.ts` + `dispatchVerb(ctx, parsed)` (`verbs.wire.ts`), map `ViewSigError` / `CAS_CONFLICT` to `{ outcome: "CONFLICT", exitCode: 4, frame, error }` and `CapcliDomainError` to `{ outcome, exitCode: err.exitCode, error: TransportErrorPayload }`.
5. **`flags.core.ts` & `format.core.ts`:**
   - `flags.core.ts`: Implement exact Section 0 contract (`rejectBannedFlagsCore`, `resolveEffectiveTtyCore`, `extractCapcliShellArgsCore`). Strip universal Capcli flags (`--permit`, `--scope-key`, `--intent`, `--corr`, `--env`, `--dry-run`, `--confirm`, `--pick`, `--out`, `--quiet`, `--no-color`, `--help`) out of `argv` into `headers` and normalize positional command shapes (`emit <target> <json>`, `query <view> [json]`, `inspect <target>`, `permit <sub> [arg]`, `data <sub> [arg]`) into `--flag` `passthroughArgv` compatible with `@dyffr/cli` `parseCliArgs`.
   - `format.core.ts`: Implement exact Section 0 contract (`formatDiagnosticSpanCore`, `formatControlFooterCore`, `formatControlResultCore`, `assertTokenCageCore`). Zero table rendering (`@dyffr/cli` `renderHumanTable` owns TTY tables).
6. **`channel.wire.ts` & `mcp.wire.ts`:**
   - `channel.wire.ts`: Enforce `rejectBannedFlagsCore` first; route CLI-only lifecycle verbs (`init`, `up`, `down`) directly via `dispatchVerb` + `formatControlResultCore` / `@dyffr/cli` `writePrimaryFrame`/`writeStderrError`; route `mcp` to `runCapcliMcpServer`; route all other verbs to `serveCli(createCapcliTransportApp(...), { argv: passthroughArgv, isTty: effectiveTty, authHeader, headers })`.
   - `mcp.wire.ts`: Zero `console.*` calls; directly return `serveMcp(app, options)` from `@dyffr/mcp`.
7. **`packages/cli/src/index.ts`:**
   - Pure export barrel exporting `runCliMain`, `runCapcliMcpServer`, `createCapcliTransportApp`, `dispatchVerb`, `runVerifyVerb`, `runInitVerb`, `runInitScaffoldVerb`, `runEmitVerb`, `runApplyVerb`, `runPermitVerb`, `runDataVerb`, `runStatusVerb`, `runViewVerb`, `runUpDaemon`, `runDownDaemon`, `generateSkillMd`, `verifySurfaceConformance`, `collectWorktreeArchive`, `resolveClientPayloadInput`, `writeBundleExportFiles`, `writeClientOutputFile`, `invokeRpcVerb`, `resolveRpcEndpoint`, `startDaemonRpcListener`, plus public types from `./surface.types`. Zero internal `sync-cache` / `flags` / `format` exports.

---

## 4. Worker D — Capcli Verbs, Governance Surface & `SKILL.md`

### Exclusive Write Set
- **EDIT** `packages/cli/src/surface.types.ts`
- **EDIT** `packages/cli/src/verbs.wire.ts`
- **EDIT** `packages/cli/src/actions.wire.ts`
- **EDIT** `packages/cli/src/views.wire.ts`
- **EDIT** `packages/cli/src/init.wire.ts`
- **EDIT** `packages/cli/src/daemon.wire.ts`
- **EDIT** `packages/cli/src/skill.core.ts`
- **EDIT** `packages/cli/src/surface-verify.wire.ts`
*(Leave `archive.core.ts`, `archive.wire.ts`, `default-views.core.ts`, `rpc.wire.ts`, `scaffold.core.ts` compliant as-is unless imports require type sync with `surface.types.ts`.)*

### Tasks
1. **`surface.types.ts`:**
   - Remove `@dyffr/cli` (`DyffrSyncFormat`) and `@dyffr/merkle` (`MerkleTrie`) imports completely.
   - Remove `SyncCacheState`, `json`, `format`, `since`, `fields`, `budget`, `after`, `have`, `repair`, `ifState` from `VerbCommandOptions`.
   - Add `VerbResult` (exact Section 0 shape) and `RegistryViewColumn` import from `@capcli/protocol`.
2. **Replace `CliEnvelope` / `okEnvelope` with `VerbResult` across all verb modules:**
   - `init.wire.ts`: `runInitVerb`, `runInitScaffoldVerb` return `Promise<VerbResult>` / `VerbResult`.
   - `daemon.wire.ts`: `runDownDaemon` returns `Promise<VerbResult>`.
   - `views.wire.ts`: `runStatusVerb` and `runViewVerb` return `VerbResult` (`runViewVerb` populates `entities: res.items`, `readEpoch: res.read_epoch`, `keyField: "id"`, `nextCommand: "capcli status"`).
   - `actions.wire.ts`: Remove `lowerIfStateFence` import from `./dyffr.wire` and `okEnvelope` import. `runEmitVerb`, `runApplyVerb`, `runPermitVerb`, `runDataVerb` return `VerbResult` / `Promise<VerbResult>`; `runEmitVerb` builds `precondition` strictly from `opts.expectedEpoch`.
3. **`verbs.wire.ts`:**
   - Remove imports of `dyffr.wire.ts`, `mcp.wire.ts`, `flags.core.ts`, and `envelope.core.ts`.
   - Export `dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand): Promise<VerbResult>` and `runVerifyVerb(...) : Promise<VerbResult>`.
   - Enforce RPC forwarding via `invokeRpcVerb` for all operational verbs (`status`, `inspect`, `query`, `emit`, `verify`, `apply`, `permit`, `data`, `down`) whenever `ctx.endpoint !== undefined`; route locally only when running in-process daemon/bootstrap mode.
4. **`skill.core.ts` & `surface-verify.wire.ts`:**
   - `skill.core.ts`: Update `renderSkillMdCore` / `checkSkillDriftCore` contract for `<= 30`-line `SKILL.md` referencing Day-1 canonical `@dyffr` wire syntax (`@<scope>/<state>:<cas>~<viewsig>`, `=`, `=:<cas>`, `+`, `~`, `-`, `>`, `<`, `...`, `!big`, `?!`, `--since`, `--if-state`, `--have`, `--repair`, `--budget`, `--fields`, `--format`).
   - `surface-verify.wire.ts`: Remove `envelope.core.ts` imports; call `rejectBannedFlagsCore` (`./flags.core`), `assertTokenCageCore` (`./format.core`), and `renderSkillMdCore` / `checkSkillDriftCore` (`./skill.core`) to verify Stage 7 Surface conformance.

---

## 5. Merge & Verification Gate (Post-Parallel Barrier)

Run in exact order after all 4 workers complete:

1. `bun install` (materializes real `@dyffr/*` from `dyffr#qa` into `bun.lock`)
2. `bun run lint` (`biome check . && bun run scripts/gate.ts && knip --no-progress && jscpd --config .jscpd.json`)
3. `bun run typecheck` (`tsc --noEmit -p tsconfig.base.json`)
4. `bun test`
5. Assert zero occurrences in `packages/{protocol,sdk,engine,governance}/src/` of `@dyffr`, `CBOR`, or `BLAKE3`, and zero occurrences in `packages/cli/` of `@dyffr/{sdk,store,wal,gate}`, `CliEnvelope`, `--json`, `okEnvelope`, or `fence-map`.
