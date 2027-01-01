Composable Modules (Day-1 Canonical, Zero Legacy)

> **Status:** Locked Execution Plan  
> **Scope:** Compile-time composable modules inside single `active_bundle_sha` and SQLite WAL SSOT (`capcli.db` schema v4 unchanged).  
> **Execution Model:** Wave-gated parallel agent fan-out with disjoint file ownership. No speculative abstractions, no AST linker, no DB migration.

---

## 0. Non-Negotiable Repo & Design Laws (Every Agent Must Obey)

1. **Zero backward compat / zero aliasing / zero shims.**
   - No `V2`/`Legacy`/`Old`/`Compat` exports, no dual separators (`<ns>.*` + `<ns>_*`), no `export type X = Y`, no `ReturnType<...>` pass-through aliases, no empty `interface X extends Y {}`, no `export *` in `index.ts`.
   - No `namespace` field duplicating `id` (v1 locks `namespace === id`).
   - No `visibility: "isolated"` anywhere.
   - Do **not** add new `DiagnosticCode` values (keep the closed 44-code table). Use `E_VERIFY_SCOPE`, `E_VERIFY_AST`, `E_VERIFY_COMPILE`, `E_CONTRACT_VIOLATION`.
2. **Strict FCIS & package DAG.**
   - `protocol -> {runtime, sdk, wire} -> engine -> {io-server, sql-view-server} -> governance -> surface -> client -> cli`; `ext-sdk` is a strict leaf (untouched).
   - File suffixes in `packages/*/src/`: `index.ts`, `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.wire.ts` only. Tests strictly in `packages/<pkg>/test/*.test.ts`.
   - `protocol`: 0 deps, sync-pure, zero `async`, zero `node:*`/`bun:*`.
   - `node:*`/`bun:*`: `packages/runtime/src/*.adapter.ts` only (`bun:sqlite` only in `sqlite.adapter.ts`).
   - `*.core.ts`: pure, no `@capcli/runtime`, no `async`, no mutable outer/module state, no `*.wire.ts`/`*.adapter.ts` imports.
   - `dyffr` strictly confined to `surface` and `client`; zero `dyffr` in `cli` (including `tsconfig.json` paths).
   - Single sequence law (`bumpMutationSeq`), single registry accessor (`readActiveRegistry(store)`), sealed `EngineStore`.
3. **Zero comments, strict types, strict tests.**
   - **Zero comments** in any code or config file (shebangs and functional SQL/TS directives only).
   - Zero `any`, zero `as` casts (except `as const`), zero `!`, zero floating promises, `isolatedDeclarations: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, `snake_case` everywhere.
   - Zero `mock`/`spyOn`/`mock.module`, zero `.skip`/`.todo`/`.only`, zero weak matchers (`toBeDefined`, `toBeTruthy`, `toBeFalsy`, `toBeTypeOf`). Aggregate coverage `>= 0.90`.
   - Do **not** touch `@capcli/sdk` (`cell()`/`s.*` stay clean—no `.visibility()` or `.module()` DSL), `@capcli/wire`, `@capcli/io-server`, or `capcli.db` schema v4.
4. **Locked domain invariants.**
   - **Single separator:** `<ns>__<id>` authored explicitly across cells, SQL views, `ExternalViews` providers (`<ns>__<provider>.<view>` matching `instance.json.servers[].id`), resources, `topic.<ns>__<name>`, `endpoint://<ns>__<name>`, `vault://<ns>__<name>`. **Zero AST linker.**
   - **Sole visibility SSOT:** `SystemManifest.modules[].exports`. `governance` derives `module` + `visibility: "public" | "private"` into registry/bundle schemas. `.meta("module", "<id>")` is passive CDC `meta_tags` passthrough only—**zero** kernel auth semantics.
   - **Precedence:** `private` gate executes **before** wildcard (`*`, `emit:*`, `view:*`, `io:*`) right checks. Explicit grants only (no `emit:<ns>__*` wildcard).
   - **Exit codes:** Static cross-module access to `private` = `E_VERIFY_SCOPE` (exit `1`). Runtime external/cross-module emit to `private` = `E_CONTRACT_VIOLATION` (exit `1`). **Never** `E_HIDDEN_TARGET` (exit `4`).
   - **Source & digest:** Workspace-vendored `modules/<id>/` only (`source === "modules/<id>"`, flat depth-1, no module→module deps, zero `private/` paths). `sha256` = canonical LF-normalized sorted `(rel_path, bytes)` digest over `cells/`, `views/`, `resources/`, `contracts/views/`, `lib/`, `scenarios/` (excludes `extensions/`, `tsconfig.json`, `.capcli-root`, `instance.json`).
   - **Explicit v1 boundary:** `private` = call + SQL-view + surface encapsulation, **not** confidentiality from `view:journal`, `bundle.schema`, `capcli-ext-fs`, or `inspect <corr_id>`. Steward `data repair <cell:pk>` stays allowed on quarantined `private` cells.

---

## 1. Pre-Flight Gate (Agent P0 — 2 Checks, Blocks Wave 2/3 Only)

Run **before** coding Wave 2/3 and paste findings verbatim into the execution log:
1. Inspect `extensions/capcli-ext-fs/src/schema.core.ts` (and related tests) to confirm whether the `snake_case` validator accepts `__` (`kb__node`). If strict segment matching rejects `__`, Agent 1C owns the minimal fix strictly inside `extensions/capcli-ext-fs/`.
2. Inspect `packages/surface/src/denial.wire.ts` and `packages/governance/src/thrash.wire.ts` to confirm whether `E_CONTRACT_VIOLATION` increments the 5-denial `TransportApp` thrash cooldown. Record the exact behavior and align `docs/capcli.architecture.md` to truth (do not silently alter unrelated denial semantics).

---

## 2. Parallel Agent Wave Graph

```text
Wave 0 (Serial, blocking):   [Agent 0: @capcli/protocol]
                                     │
Wave 1 (Parallel, 3 agents): ├── [Agent 1A: @capcli/engine]
                             ├── [Agent 1B: @capcli/runtime + @capcli/sql-view-server]
                             └── [Agent 1C: extensions/capcli-ext-fs]
                                     │
Wave 2 (Serial, 1 agent):    [Agent 2: @capcli/governance]
                                     │
Wave 3 (Parallel, 2 agents): ├── [Agent 3A: @capcli/surface + @capcli/client]
                             └── [Agent 3B: docs/ + assets-src/sdk/GUIDE.md]
                                     │
Wave 4 (Serial, 1 agent):    [Agent 4: E2E integration + package-graph regen + full CI gate]
```

**Hard Rule:** Agents only write inside their assigned paths. Any needed cross-package contract change routes back to Wave 0—never work around it locally.

---

## 3. Detailed Agent Assignments

### Wave 0 — Agent 0: `@capcli/protocol` (Contract SSOT)
**Owned paths:** `packages/protocol/src/**`, `packages/protocol/test/**`
- `cell.types.ts`: define `export type EntityVisibility = "public" | "private"`; add `readonly module?: string | undefined;` and `readonly visibility?: EntityVisibility | undefined;` to `CellManifest`.
- `system.types.ts`:
  - Define `ModuleExportsSpec` (`cells`, `views`, `external_views`, `resources` as `readonly string[]`) and `ModuleManifestEntry` (`id`, `source`, `sha256`, `exports`).
  - Add `readonly modules?: readonly ModuleManifestEntry[] | undefined;` to `SystemManifest`.
  - Add `readonly module?: string | undefined; readonly visibility?: EntityVisibility | undefined;` to `ViewSpec`.
  - `RegistryCellEntry` inherits `module?`/`visibility?` via `Omit<CellManifest, ...>` (zero re-declaration).
  - Update `BundleCellSchema` via `Pick<CellManifest, ... | "module" | "visibility">` and `BundleViewSchema` via `Pick<ViewSpec, ... | "module" | "visibility">`.
  - Update `RiskCard` with `readonly unchanged_modules?: readonly string[] | undefined;` and `readonly changed_modules?: readonly string[] | undefined;` (keep existing `authority_delta`, `egress_delta`, `golden_changed`, `affected_cells` intact).
- `external-view.types.ts`: add `readonly module?: string | undefined; readonly visibility?: EntityVisibility | undefined;` to `ExternalViewSpec`.
- `cli-view.types.ts`: define `CapsModuleEntry` (`id`, `cells_total`, `exported_cells`, `quarantined`, `dlq`, `ambiguous`); add `readonly modules?: readonly CapsModuleEntry[] | undefined;` and `readonly module_filter?: string | undefined;` to `CapsResult`.
- `protocol.types.ts` + owning `*.core.ts` manifest/CLI decoders (locate existing `parseSystemManifest`, `CLI_FLAG_SPECS`, `StatusCommandOptions`, `VerifyOptions` decoders):
  - Parse `SystemManifest.modules[]` fail-closed: closed keys, `id` snake_case without `__`, `source === "modules/" + id`, lowercase 64-hex `sha256`, unique IDs, reject `private/` or `..` or `visibility` key on module entry.
  - Add pure helper `isPrivateModuleTargetCore` / `assertModulePrefixCore` / `isModuleIdQualifiedCore` in a `*.core.ts` file (single owner, reused by `engine`, `governance`, `surface`). Note: `<ns>__<local>` must have exact single `__` split, valid snake_case segments, no leading/trailing `_`, no reserved names.
  - Register `--module <id>` flag on `status` (strict `cell_id`/module-id rule, closed enum/grammar, updated help metadata).
  - Add `module?: string` to `AdmissionEmitInput` only if needed—prefer deriving caller module directly from `RegistryJson` inside `engine`!
- `index.ts`: explicit named re-exports only.
- **Tests:** strict decode/reject tests for `SystemManifest.modules[]`, `ModuleExportsSpec`, `module`/`visibility` fields, `<ns>__<id>` grammar, `--module` CLI flag parsing.
- **Exit gate:** `bun test packages/protocol && bun run typecheck`.

---

### Wave 1 — Agent 1A: `@capcli/engine` (Runtime Enforcement + Context Propagation)
**Owned paths:** `packages/engine/src/**`, `packages/engine/test/**`
- `registry.core.ts`: parse and validate optional `module` and `visibility` on cells, views, and `external_views` inside `parseRegistryJsonCore` (closed keys, `visibility === "public" | "private"`, valid `module` implies `<module>__` prefix on entity ID).
- `dispatch-admit.core.ts` + `dispatch-admit.wire.ts`:
  - Single pure authorization rule in `dispatch-admit.core.ts`: if target cell has `visibility === "private"` and caller is external (ingress `emit`, root permit, or cross-module internal call), reject with `E_CONTRACT_VIOLATION` (exit `1`) **before** any right or wildcard (`*`, `emit:*`) match.
  - Pass `callerModule` cleanly for internal child `Send` (read from emitting cell's `RegistryCellEntry.module`; never from `.meta()`).
  - Verify `emit` to `public` module exports continues to obey normal `Permit` rights (`emit:<ns>__<cell>[.<msg>]`, `require_right`, `taint`, `scope_key`, `turn_budget`, `expected_epoch`/`view_fence`).
- `dispatch-exec.core.ts` + `dispatch-exec.wire.ts` + `dispatch-commit.wire.ts`:
  - Enforce identical rule at Pre-Turn Gate and dry-run `would_deny` (share the single pure helper from `dispatch-admit.core.ts`; zero duplication).
  - Allow intra-module `ctx.send` / `ctx.awaitSend` / `prefetch[]` iff `callerCell.module === targetCell.module` (still debiting `root_id` budget and propagating `scope_key` and `taint`).
  - Block cross-module / root `ctx.send` to `private` targets as `E_CONTRACT_VIOLATION` (fault attribution: `cell` / contract violation, zero phantom commit).
  - Block `topic.<ns>__*` external emits (`E_CONTRACT_VIOLATION`, already blocked for `topic.*`) and cross-module fan-out to `private` module topics.
- `driver.types.ts`: carry `callerModule?: string | undefined` only on internal turn/admission contexts where needed—zero leaked DB types.
- `log.wire.ts`: confirm passive `meta_tags` forwarding works for `module` tag (zero visibility filtering in v1; zero reading `.meta()` for auth).
- Confirm `cell-repair.wire.ts` (`repairQuarantinedCell`) stays usable by stewards on quarantined `private` cells (no `admitSignal` block).
- **Tests:** external emit to `private` denied `E_CONTRACT_VIOLATION` even with root `*` and `emit:*`; intra-module `ctx.send` + `prefetch[]` succeeds with `scope_key`/`taint`/`turn_budget` inheritance; cross-module `ctx.send` denied `E_CONTRACT_VIOLATION`; `public` export works with explicit least-privilege permit; dry-run `would_deny` matches live denial; `repairQuarantinedCell` repairs quarantined `private` cell; `meta_tags` filters `module` passively.
- **Exit gate:** `bun test packages/engine && bun run typecheck`.

---

### Wave 1 — Agent 1B: `@capcli/runtime` + `@capcli/sql-view-server`
**Owned paths:** `packages/runtime/src/archive.wire.ts`, `packages/runtime/test/**`, `packages/sql-view-server/src/**`, `packages/sql-view-server/test/**`
- `packages/runtime/src/archive.wire.ts`:
  - Verify `collectWorktreeArchive(worktreeDir, slice?)` includes `modules/<id>/{cells,views,resources,contracts/views,lib,scenarios}/**` when unsliced, and excludes `modules/<id>/tsconfig.json` and `modules/<id>/extensions/**` (or keeps archive clean under `ARCHIVE_LIMITS` caps with strict `lstat`/`O_NOFOLLOW` confinement).
  - When `slice` matches a module ID, include that module's sources plus read-only root manifest (`system.manifest`) without leaking unrelated sibling modules.
  - Keep `worktree.wire.ts` confinement intact (reject symlinks, hardlinks, escapes, `private/` paths).
- `packages/sql-view-server/src/view.wire.ts` (and `server.wire.ts` if validating `ResolvedViewSpec`):
  - Ensure `module` and `visibility` pass through on `ResolvedViewSpec` without loss or wrapper translation (do **not** add auth policy to `sql-view-server`; `governance` + `surface` + `engine` own enforcement).
- **Tests:** archive collection for root + 2 modules, `--slice <module>`, symlink/escape rejection inside `modules/<id>/`, `ResolvedViewSpec` passthrough of `module`/`visibility` with `<ns>__<id>` SQL view names.
- **Exit gate:** `bun test packages/runtime packages/sql-view-server && bun run typecheck`.

---

### Wave 1 — Agent 1C: `extensions/capcli-ext-fs`
**Owned paths:** `extensions/capcli-ext-fs/src/**`, `extensions/capcli-ext-fs/test/**`
- Audit and (if needed) update `snake_case` name validation in `src/schema.core.ts` so `<ns>__<id>` passes for `cell_type`, `view_id`, and `bundle.schema` entries while still rejecting uppercase, leading/trailing `_`, `___`, reserved Windows/JS names, and punctuation.
- Verify `src/namespace.wire.ts`, `src/index-state.wire.ts`, and `src/write-plane.wire.ts` serve `<ns>__<id>` directories and `<view>.toon` files cleanly with zero path/handle collision.
- Do **not** hide `private` cells in `capcli-ext-fs` in v1 (explicit v1 `view:journal` contract).
- **Tests:** unit tests for `kb__node`, `kb__item_list`, rejection of `__bad`, `bad__`, `a___b`, `Bad__x`.
- **Exit gate:** `cd extensions/capcli-ext-fs && bun test && bun run typecheck`.

---

### Wave 2 — Agent 2: `@capcli/governance` (Staging, Static Proofs, Two-Tier Contracts, Cutover, Safe-Retire)
**Owned paths:** `packages/governance/src/**`, `packages/governance/test/**`
- **Staging & digest (`staging.wire.ts`, `verify.types.ts`, new pure `modules.core.ts` if cohesive):**
  - Load `system.manifest` first; for each `SystemManifest.modules[]` entry:
    - Assert flat depth-1 `modules/<id>/` exists, no nested `modules/<id>/modules/`, no `private/` references, no symlinks.
    - Compute canonical LF-normalized sorted `(rel_path, bytes)` SHA-256 over `cells/`, `views/`, `resources/`, `contracts/views/`, `lib/`, `scenarios/` (excluding `extensions/`, `tsconfig.json`). Fail `E_VERIFY_COMPILE` on mismatch against `modules[].sha256`.
    - Validate `modules[].exports` entries are unique, prefixed with `<id>__`, and resolve to real compiled module artifacts (fail `E_VERIFY_COMPILE` on dangling or unprefixed export).
    - Track `module` ownership on every staged cell, cell support file, view, resource, external view, scenario, and `lib/` file.
  - Exclude module `extensions/` from `bundle_sha256` and `StagedSourceTexts`.
- **Compile & AST checks (`verify-compile.wire.ts`, `ast-metrics.core.ts`, `ast-purity.core.ts`, `graph-refs.core.ts`, `registry-graph.core.ts`, `external-view.core.ts`):**
  - Enforce explicit `<id>__<local>` prefix on every module cell ID, view ID, `ExternalView` provider (`<id>__<provider>`), resource ID, `topic.<id>__*`, `endpoint://<id>__*`, and `vault://<id>__*`. Fail `E_VERIFY_SCOPE` / `E_VERIFY_COMPILE` on violations or unprefixed collisions across root/modules.
  - Enforce **zero AST rewriting**.
  - Reject non-literal dynamic targets in `ctx.send`, `ctx.awaitSend`, `ctx.io`, `ctx.awaitIo` inside modules (`E_VERIFY_AST`).
  - Enforce per-module `lib/` LOC ceiling (`300`/file, `1,500`/module) independent of root `lib/` ceiling. Keep `required_rights <= 12`/cell.
  - Ban relative imports escaping a module dir into root or sibling modules (`E_VERIFY_SCOPE`).
  - Ban module `subscribes` from binding un-namespaced root `topic.*` (`E_VERIFY_SCOPE`).
  - Enforce `E_VERIFY_SCOPE` on any root or cross-module reference to a `private` target across `ctx.send`, `ctx.awaitSend`, `prefetch[]`, `s.ref()`, and `subscribes` / `topic.*`.
  - Allow module internal calls strictly within the same `module`.
  - Derive `visibility: "public" | "private"` solely from `SystemManifest.modules[].exports` and stamp `module` + `visibility` onto `RegistryCellEntry`, `ViewSpec`, and `ExternalViewSpec`.
  - Stamp passive `meta.module = "<id>"` on module `RegistryCellEntry.meta` (if not contradicting existing tag) strictly for `ext-sdk` CDC `meta_tags` filtering.
  - Reject `emit:<ns>__*` wildcard in `required_rights` if declared.
- **SQL view proof (`verify-views.wire.ts`, `sql-proof.core.ts`):**
  - Reject any root or cross-module SQL view whose AST `FROM`/predicate references a `private` `cell_type` (`E_VERIFY_SCOPE`).
  - Require module SQL views to bind `:scope_key` and pass full `view_isolation` proof unchanged.
- **Two-tier `contracts.d.ts` (`contracts-dts.core.ts`, `bundle-fs.wire.ts`, `verify-run.wire.ts`):**
  - Root/public `contracts.d.ts`: emit root entities + module **`public`** exports only (omit all `private` cells, views, topics, resources).
  - Module-local `contracts.d.ts` (used when typechecking module sources and inside `--slice <module>` worktrees): emit that module's full surface (public + private) with zero sibling-module leaks.
  - Keep root `tsconfig.json` and module `tsconfig.json` typecheck programs isolated so `declare module "@capcli/sdk"` never merges private module types into root.
- **Scenarios (`scenario-run.wire.ts`, `scenario-store.wire.ts`, `verify-tail.wire.ts`):**
  - Pass `scenarioModule` ownership into scenario harness: module-owned `scenarios/` may emit to that module's own `private` cells during `verify`; root `scenarios/` and other modules' `scenarios/` are denied with `E_CONTRACT_VIOLATION`.
- **Merged bundle, `RiskCard`, & safe-retire (`bundle-seed.core.ts`, `bundle.wire.ts`, `diff.core.ts`, `safe-retire.core.ts`, `apply.wire.ts`, `cutover.wire.ts`):**
  - Emit one merged `RegistryJson` and one `active_bundle_sha`; atomic `FullCutoverCommitInput` upgrades root + module `CellStateUpgrade` and `SignalPayloadUpgrade`, emitting `bundle_changed` with `direction: "forward" | "rollback"`.
  - Keep `ChangeClass` strictly closed (6 values).
  - Populate `RiskCard.unchanged_modules` / `RiskCard.changed_modules` (group unchanged modules cleanly; **never** suppress `authority_delta`, `egress_delta`, or `golden_changed` when a module bump touches `io:*`, `required_rights`, or `golden` fixtures).
  - Gate module removal through `SafeRetireMetrics`: block dropping a module if any of its cells have live rows, queued `signals`, or pending `io_outbox` without explicit `retire`.
- **Tests:** digest tamper rejection, prefix enforcement, export SSOT (self-declared public ignored/rejected), dynamic target `E_VERIFY_AST`, SQL `view_proof` blocking `private` `cell_type`, `s.ref()`/`subscribes`/`prefetch[]` `E_VERIFY_SCOPE`, per-module `lib/` LOC isolation, module vs root scenario isolation, two-tier `contracts.d.ts` leakage check, `RiskCard` surfacing bumped module egress/rights/golden while collapsing unchanged modules, `SafeRetireMetrics` blocking live module removal, atomic rollback `bundle_changed`.
- **Exit gate:** `bun test packages/governance && bun run typecheck`.

---

### Wave 3 — Agent 3A: `@capcli/surface` + `@capcli/client`
**Owned paths:** `packages/surface/src/**`, `packages/surface/test/**`, `packages/client/src/**`, `packages/client/test/**`
- `bundle-schema.core.ts`: project `module` and `visibility` onto `BundleCellSchema` and `BundleViewSchema` verbatim (no hiding in v1 `view:journal` contract).
- `permit.wire.ts` (`assertGrantableRightsCore`):
  - Reject explicit grants naming `private` cells or `private` views (`E_CONTRACT_VIOLATION` or `E_PERMISSION_DENIED` per grant grammar — document clearly, never silently grant).
  - Reject `emit:<ns>__*` (and `view:<ns>__*`, `io:<ns>__*`) module-namespace wildcards so module bumps cannot silently widen authority.
  - Keep explicit `emit:<ns>__<cell>[.<msg>]`, `view:<ns>__<view>`, `io:<ns>__<res>.<op>` for `public` exports working.
- `caps-projection.core.ts`, `registry-projection.wire.ts`, `caps-sync.wire.ts`, `status-verb.wire.ts`:
  - Default `status --caps`: omit `private` module internals; collapse each module to one `CapsModuleEntry` summary row (strictly within L2 `<= 150` token cage).
  - `status --caps --module <id>`: expand that module's `public` exports (and `private` only when scoped with `--slice <id>`). Fail typed on unknown `--module`.
- `emit.wire.ts`, `query-sync.wire.ts`, `external-query.wire.ts`, `inspect.wire.ts`:
  - Verify external `emit`/`query` hitting `private` cells/views fail `E_CONTRACT_VIOLATION` (exit `1`).
  - Keep `inspect <corr_id>` and `data repair <cell:pk>` functional per v1 contract.
- `skill.wire.ts`: confirm `SKILL.md` remains `<= 500` tokens with zero `private` module internals.
- `scaffold.core.ts` & `init.wire.ts`: root `tsconfig.json` excludes `modules/**`; `init worktree --slice <module>` writes module-local `contracts.d.ts` and module `tsconfig.json`.
- `init-template.wire.ts`: verify template extension servers install exclusively into `instance.json.servers[]` (never `system.manifest`), matching `<ns>__<provider>`.
- `packages/client/`: wire `--module <id>` through protocol `CLI_FLAG_SPECS` / `ParsedCommand` and formatters (`compact`/`json`/`human`). Zero duplicated flag tables; zero `@dyffr` leaks into `cli`.
- **Tests:** `status --caps` collapse + token cage `<= 150` tok + `--module <id>` expansion; `SKILL.md` omits `private`; `permit grant` rejects `emit:kb__*` and private target; `emit`/`query` reject `private` with exit `1` `E_CONTRACT_VIOLATION`; `data repair` works on quarantined `private` cell; root `tsconfig.json` excludes `modules/**`.
- **Exit gate:** `bun test packages/surface packages/client && bun run typecheck`.

---

### Wave 3 — Agent 3B: Documentation & Shipped SDK Guide
**Owned paths:** `docs/capcli.architecture.md`, `docs/capcli.project-structure.md`, `docs/extension/capcli-ext-fs.md`, `packages/surface/assets-src/sdk/GUIDE.md`
- Update all four files in place (no duplicate module spec docs, no legacy notes, Day-1 canonical tense):
  - `docs/capcli.architecture.md`: add concise Composable Modules subsection (workspace `modules/<id>/`, canonical `sha256`, `<ns>__<id>` explicit authoring with zero AST linker, `exports` sole SSOT, first-class `module`/`visibility`, `.meta("module")` passive CDC-only, `E_VERIFY_SCOPE` / `E_CONTRACT_VIOLATION` precedence before wildcards, explicit-only grants, v1 `view:journal`/`bundle.schema`/`inspect <corr_id>` non-confidentiality, steward `data repair`, `SafeRetireMetrics` removal gate, `RiskCard` deltas, per-module `lib/` ceiling, actual thrash-breaker behavior from P0).
  - `docs/capcli.project-structure.md`: add `modules/<id>/` to workspace tree, root `tsconfig.json` `exclude: ["modules/**"]`, per-module `lib/` budget, two-tier `contracts.d.ts` note.
  - `docs/extension/capcli-ext-fs.md`: document `<ns>__<id>` snake_case `__` acceptance and explicit v1 `view:journal` visibility of `private` rows.
  - `packages/surface/assets-src/sdk/GUIDE.md`: add short module authoring rules (explicit `<ns>__<id>`, `exports` SSOT, zero dynamic `ctx.send`/`ctx.io` targets, `.meta("module")` CDC-only).
- **Do NOT hand-edit `docs/package-graph.md`** (Wave 4 regenerates it).
- **Exit gate:** links, symbols, and code headings match live repo symbols (`scripts/gate/docs-check.wire.ts` passes in Wave 4).

---

### Wave 4 — Agent 4: E2E Integration, Regen & Full Gate (Single Owner)
**Owned paths:** `docs/package-graph.md` (generated), E2E test under `packages/surface/test/` (or existing E2E suite)
1. Author a deterministic E2E test with **root app + 2 stateful modules (`kb`, `wf`)** exercising all 5 acceptance criteria:
   - Public + private cells, SQL views, a resource + `vault://` + `endpoint://`, an `ExternalView` (`kb__graph.impact`), a module scenario, and a golden fixture—without touching root `cells/`.
   - Root emits to `kb__public` succeed with explicit least-privilege permit; root/wildcard emits to `kb__private` fail `E_CONTRACT_VIOLATION` (exit `1`); `permit grant` rejects `emit:kb__*`.
   - `kb__private` communicates with sibling cells/views via `ctx.send` and `prefetch[]` preserving `scope_key`, `taint`, and `turn_budget`.
   - `FullCutoverCommitInput` atomically upgrades root + module cells and signals on module version bump (including `rollback` direction in `bundle_changed`); `RiskCard` collapses unchanged `wf` and flags bumped `kb` authority/egress/golden deltas; dropping live `kb` fails `SafeRetireMetrics` until retired.
   - `status --caps` omits `private` internals within `<= 150` tok; default `contracts.d.ts` and `SKILL.md` omit `private` internals; `view_isolation` proves zero cross-scope leaks; steward `data repair` un-quarantines a quarantined `private` cell.
2. Regenerate graph:
   ```sh
   bun run scripts/gate/package-graph.wire.ts
   ```
3. Run full gate sequence (zero failures allowed):
   ```sh
   bun run lint
   bun run typecheck
   bun run gate --strict
   bun run test
   bun run build
   bun run verify:pack
   bun run compile
   ```
4. Verify compiled binary `< 160 MiB`, reproducible build SHA across two consecutive `build && compile` runs, and clean `git status`.

---

## 4. Acceptance Checklist (Merge Blocker)

- [ ] Zero `private/` paths in `SystemManifest`; zero `visibility: "isolated"`; zero AST rewriting.
- [ ] Zero `V2`/`Legacy`/`Compat` exports, zero pass-through type aliases, zero comments, zero `as` casts (except `as const`), zero `any`.
- [ ] `capcli.db` stays schema v4; diagnostic code table stays at 44 codes.
- [ ] `@capcli/sdk`, `@capcli/wire`, `@capcli/io-server`, `@capcli/ext-sdk` remain untouched.
- [ ] `SystemManifest.modules[].exports` is the sole visibility SSOT; `.meta("module")` has zero kernel auth semantics.
- [ ] `private` check executes before wildcard (`*`, `emit:*`) matching; exit `1` `E_CONTRACT_VIOLATION` runtime / `E_VERIFY_SCOPE` static.
- [ ] `capcli-ext-fs` accepts `<ns>__<id>` cleanly; root `tsconfig.json` excludes `modules/**`.
- [ ] All gates green, aggregate coverage `>= 0.90`, `docs/package-graph.md` regenerated, binary `< 160 MiB`.
