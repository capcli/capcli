# `capcli` — Production Project Structure

Canonical repository layout, package DAG, intra-package FCIS layer rules, gate invariants, build/compile pipeline, and runtime workspace topology. Derived directly from `scripts/gate/`, `scripts/build-packages.ts`, `biome.json`, `tsconfig.base.json`, `knip.json`, `.jscpd.json`, `bunfig.toml`, `.github/workflows/ci.yml`, and `docs/capcli.architecture.md`.

---

## 1. Repository Root Topology

```text
capcli/
├── .githooks/
│   └── pre-commit                 # Runs `bun run lint` + `bun run typecheck`
├── .github/
│   ├── actions/setup-bun/
│   │   └── action.yml             # Pins Bun 1.2.15, caches ~/.bun/install/cache, runs `bun install --frozen-lockfile`
│   ├── workflows/
│   │   └── ci.yml                 # Gate -> cross-OS test (ubuntu, macos) -> deterministic build/compile/smoke
│   └── CODEOWNERS                 # Mandatory @maintainers review on configs, packages, scripts, .github, docs
├── docs/
│   ├── capcli.architecture.md     # Canonical v1.0 runtime & primitive spec
│   ├── capcli.demo.md             # Reference E2E escrow workspace & 10-verb walkthrough
│   └── capcli.project-structure.md # This document
├── packages/                      # Bun workspaces (build order: protocol -> contracts -> sdk -> engine -> governance -> cli)
│   ├── protocol/                  # @capcli/protocol
│   ├── contracts/                 # @capcli/contracts (Eden surface only)
│   ├── sdk/                       # @capcli/sdk
│   ├── engine/                    # @capcli/engine
│   ├── governance/                # @capcli/governance
│   └── cli/                       # @capcli/cli
├── scripts/
│   ├── gate/                      # Static AST, type, layer, purity, test, and scaffold gate modules
│   │   ├── boundaries.ts          # DAG, cross-package, asset, wire, and pure-global boundaries
│   │   ├── comments.ts            # Zero-comment enforcement across code and config
│   │   ├── hash-comments.ts       # YAML/TOML/shell hash-comment lexer (preserves line-1 #! shebang)
│   │   ├── layer-contracts.ts     # Pure index barrels, anti-alias, anti-reexport, anti-passthrough checks
│   │   ├── layers.ts              # File-role naming (index/types/core/wire), import matrix, dead-module reachability
│   │   ├── pure-checks.ts         # Immutability, zero module state, anti-branch-chain, anti-multi-file-switch
│   │   ├── quality-checks.ts      # LOC/complexity ceilings, concise arrows, security sinks, SSOT, no stubs
│   │   ├── scaffolds.ts           # package.json dep/scaffold validation, import cycle detection
│   │   ├── test-checks.ts         # Anti-mock, anti-skip, anti-shallow/tautological test checks
│   │   ├── type-checks.ts         # Zero any/unknown, zero non-const casts/!, zero floating promises
│   │   ├── type-core.ts           # Recursive type-graph walker + boundary validator allowlist
│   │   └── types.ts               # Closed allowlists/denylists and package graph invariants
│   ├── build-packages.ts          # Topological ESM + .d.ts build + embedded assets emitter
│   ├── gate.ts                    # Repo gate runner (`--fix-comments`, `--strict`)
│   ├── shared.ts                  # Shared tsconfig.base.json parser
│   ├── test-invariants.ts         # `deepFreeze`, `withTempDir`, `assertIdempotent`, `assertRoundTrip`
│   └── test-preload.ts            # Sets TZ=UTC; fails exit if cwd, process.env, or tmpdir leaks
├── .gitattributes                 # Enforces LF line endings
├── .gitignore                     # Ignores node_modules/, dist/, coverage/, .capcli/, packages/*/assets/
├── .jscpd.json                    # Zero-tolerance copy-paste threshold (minTokens=50, minLines=5, non-test code)
├── biome.json                     # Formatting (width=140, 2 spaces) & strict lint (`noExplicitAny`, `noConsoleLog`, etc.)
├── bun.lock                       # Frozen Bun lockfile
├── bunfig.toml                    # `coverage=true`, `coverageThreshold=0.90`, `timeout=15000`, test-preload
├── knip.json                      # Dead-file/export/dep detector anchored on `packages/*/src/index.ts` & scripts
├── package.json                   # Workspace root scripts (`lint`, `typecheck`, `test`, `build`, `compile`, `ci`)
└── tsconfig.base.json             # `strict`, `isolatedDeclarations`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`
```

---

## 2. Package Dependency DAG & Bans

### Allowed Workspace Graph (Strict Acyclic)

| Package | Workspace Name | Allowed `@capcli/*` & `@dyffr/*` Dependencies | External Runtime Allowances |
|---|---|---|---|
| `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files) |
| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol`, `@capcli/contracts` | Zero external npm dependencies |
| `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/contracts`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/{protocol,sdk}/`, `node:fs`, `node:path`, Bun/Web native APIs |

### Hard Dependency & API Bans (Enforced by `scripts/gate/`)

1. **Zero `@dyffr` / `cbor` / `blake3` leakage into core layers:** `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance` fail gate on any `@dyffr/*`, `cbor*`, or `blake3*` import/dependency; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`.
2. **Zero stateful `@dyffr` polyfills in CLI:** `@capcli/cli` fails gate on `@dyffr/store*`, `@dyffr/wal`, or `@dyffr/gate` (Engine owns SQLite durability, `dedup_keys`, and `deliver_at`).
3. **Subpath & self-import ban:** `@capcli/<pkg>/<subpath>` and self-package imports are forbidden; import only package root (`@capcli/<pkg>`).
4. **Cross-package relative path ban:** Relative imports escaping `packages/<pkg>/` are forbidden.
5. **Native-first bans (`BANNED_NPM_DEPS` & `NATIVE_REPLACED_NODE_IMPORTS`):**
   - Banned Node modules in `packages/*/src/`: `node:buffer`, `node:child_process`, `node:crypto`, `node:http`, `node:https` (and bare equivalents) — use `Bun.CryptoHasher`, `crypto.subtle`, `Bun.spawn`, `Bun.serve`, `fetch`, `Uint8Array`, `Bun.zstdCompressSync`.
   - Banned npm packages: `better-sqlite3`, `sqlite3`, `uuid`, `nanoid`, `axios`, `node-fetch`, `got`, `undici`, `ws`, `express`, `fastify`, `hono`, `koa`, `commander`, `yargs`, `minimist`, `dotenv`, `fs-extra`, `glob`, `fast-glob`, `rimraf`, `mkdirp`, `chokidar`, `lodash*`, `underscore`, `moment`, `dayjs`, `date-fns`, `chalk`, `kleur`, `ora`, `@aws-sdk/client-s3`, `redis`, `ioredis`.

---

## 3. Intra-Package FCIS Star Topology & File Roles

Every non-test file under `packages/*/src/` **must** match one of five strict suffixes, enforced by `scripts/gate/layers.ts` and `scripts/gate/layer-contracts.ts`:

```text
packages/<pkg>/
├── package.json              # Must NOT carry `capcliScaffold: true` in production (`--strict` rejects)
├── src/
│   ├── index.ts              # [index] Pure export barrel ONLY
│   ├── *.types.ts            # [types] Closed TS types/interfaces/type-aliases ONLY
│   ├── *.core.ts             # [core]  Pure stateless functional leaves ONLY
│   ├── *.adapter.ts          # [adapter] Raw DB/FS/net/env/clock/spawn/stdio/asset I/O leaves ONLY
│   └── *.wire.ts             # [wire]  Pure composition/orchestration shell (bridges core + adapter -> index.ts)
├── test/
│   └── *.test.ts             # Unit/integration tests (isolated from src/ so build/assets never bundle tests)
├── assets/                   # [gitignored] Build-emitted embedded assets (governance/assets/ts-lib, cli/assets/sdk)
└── dist/                     # [gitignored] Built ESM bundle + .d.ts declarations
```

### Why Tests Live in `packages/<pkg>/test/*.test.ts` (Never `src/*.test.ts`)

1. `scripts/build-packages.ts` recursively copies `packages/{protocol,sdk}/src/` into `packages/cli/assets/{protocol,sdk}/` — placing tests in `src/` would embed test files into `.capcli/public/{protocol,sdk}/`.
2. `scripts/build-packages.ts` recursively runs `tsc --emitDeclarationOnly` over all `.ts` files under `packages/*/src/` — placing tests in `src/` would pollute `packages/*/dist/` with test `.d.ts` files.
3. `tsconfig.base.json`, `knip.json`, and `scripts/gate.ts` (`isTestPath`) fully include `packages/<pkg>/test/*.test.ts`.

### Intra-Package Import & Export Matrix

| Source Role | Allowed Local Product Imports | Statement / Export Rules | Purity Enforcement |
|---|---|---|---|
| `src/index.ts` (`index`) | `*.types.ts`, `*.wire.ts` | **ONLY** `ExportDeclaration` (`export { a } from './x.wire'`, `export type { T } from './x.types'`). Zero `export *`, zero aliases (`as`), zero direct `*.core.ts` exports. | Pure barrel only |
| `*.types.ts` (`types`) | `*.types.ts` | Zero `export ... from`, zero aliases, zero pass-through `type A = B` / `interface A extends B {}`. | Pure in `@capcli/protocol` & `@capcli/sdk`; types-only everywhere |
| `*.core.ts` (`core`) | `*.types.ts` **ONLY** | **Cannot import other `*.core.ts`, `*.adapter.ts`, or `*.wire.ts`**. Must be reachable from `src/index.ts` via `valueEdges`. | Full purity (`pure-core-zero-io`, `pure-immutability`, `pure-no-module-state`) |
| `*.adapter.ts` (`adapter`) | `*.types.ts` **ONLY** | **ONLY** files allowed to import `node:*`, `bun:*`, `fetch`, `Date`, `process`, `Bun.spawn`, `assets/**`, `console`. Must be reachable from `src/index.ts`. | Imperative I/O driver leaf; zero business logic |
| `*.wire.ts` (`wire`) | `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.wire.ts` | Composes `*.core.ts` + `*.adapter.ts` into exported symbols (cannot re-export imported identifiers directly or alias via `const x = imp`). Must be reachable from `src/index.ts`. | Zero raw I/O (`wire-zero-io`); zero module state |

### Critical `*.core.ts` Coding Constraints

1. **Same-function mutation only (`pure-immutability`):** A `*.core.ts` helper cannot mutate an array/map passed via parameter or captured from an outer function closure (e.g., nested AST visitor `walk(node)` doing `out.push(...)` fails). Use iterative `while (stack.length > 0)` loops with local `const out = []` or pure array spreads/returns.
2. **Zero `*.core.ts -> *.core.ts` edges:** Shared pure abstractions belong in upstream `@capcli/sdk` (e.g., `canonicalizeJcs`, `hmacSha256Hex`) or are composed inside `*.wire.ts` using `*.types.ts` as the shared contract.
3. **Zero `JSON.parse()` `any` leakage:** Boundary inputs enter as `unknown` **only** on parameters inside `*.adapter.ts` or filenames containing `jcs` / `json-schema` / `jsonschema` (`isBoundaryValidatorFile`), validated into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts.

---

## 4. Hard Code, Type, Test & CI Ceilings

| Dimension | Hard Limit / Rule | Enforcer |
|---|---|---|
| **Comments** | **0 comments** anywhere (`.ts`, `.json`, `.yml`, `.toml`, `.sh`; only line-1 `#!` shebang allowed in `.sh`/hooks; standalone string statements banned) | `scripts/gate/comments.ts` |
| **File length** | `≤ 250` lines (`packages/*/src/**`, `scripts/**`); `≤ 400` lines (`*.test.ts`) | `scripts/gate/quality-checks.ts` |
| **Function size & complexity** | `≤ 35` statements; `≤ 12` branches; no `4+` `if/else-if` chains; no discriminated-union `switch` duplicated across `2+` files | `quality-checks.ts`, `pure-checks.ts` |
| **Control flow hygiene** | Concise arrows (`x => expr`, no `{ return expr; }`); no nested ternaries; no redundant `else` after `return`/`throw`; no single-use var immediately returned | `quality-checks.ts` |
| **Type strictness** | Zero `any`; zero `unknown` outside boundary-validator params; zero `as` casts (except `as const`); zero `!` non-null assertions; zero floating Promises; `isolatedDeclarations` + `exactOptionalPropertyTypes` | `type-checks.ts`, `biome.json`, `tsconfig.base.json` |
| **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `packages/protocol/src/` | `quality-checks.ts` |
| **Console / stdout** | `console` and `process.stdout`/`Bun.stdout` **allowed only** in `packages/cli/src/stdio.adapter.ts`, `packages/sdk/src/stdio.adapter.ts` (plus `scripts/`) | `biome.json`, `quality-checks.ts` |
| **Stubs & dead code** | Zero `TODO`/`FIXME`/`HACK`/`not implemented`; zero empty/trivial stub returns; zero circular imports; zero unused exports/files (`knip`); zero copy-paste `≥ 50` tokens / `≥ 5` lines (`jscpd`) | `quality-checks.ts`, `scaffolds.ts`, `knip`, `jscpd` |
| **Tests** | `≥ 90%` coverage (`bunfig.toml` threshold ratchet prevents reduction in PRs); zero `mock`/`spyOn`/`mock.module`; zero `.skip`/`.todo`/`.only`; zero weak matchers (`toBeDefined`, `toBeTruthy`, `toBeFalsy`, `toBeTypeOf`); zero literal/tautological `expect()`; zero `cwd`/`env`/`tmpdir` leaks | `test-checks.ts`, `test-preload.ts`, `ci.yml` |
| **API stability** | Zero `export ... (V2\|Legacy\|Old\|Compat)` additions in `packages/*/src/**/*.ts` | `ci.yml` |

---

## 5. Production Package Layout (File-by-File Map)

### 5.1 `packages/protocol` (`@capcli/protocol`)

Zero dependencies. 100% pure across all `src/` files (including `*.wire.ts`). Single source of truth for shared primitive contracts, interfaces, types, and frozen constants consumed by all workspace packages; embedded into `packages/cli/assets/protocol/`.

```text
packages/protocol/
├── package.json
├── src/
│   ├── index.ts                 # Pure export barrel
│   ├── wire.types.ts            # DiagnosticCode/Domain/ExitCode (SSOT), Envelope, Affordance, Effect (5), Signal (16), JcsValue, TurnEnvelope/Result
│   ├── schema.types.ts          # SchemaNode AST, phantom TS carriers, @pii/@secret/@volatile/@noise/@ref/index/doc metadata
│   ├── cell.types.ts            # CellManifest, CellContext, TurnHandler, Upcaster, Fixture, Transition, ViewFenceSpec
│   ├── resource.types.ts        # ResourceSpec, EndpointRef, VaultRef, HttpOpSpec, WebhookSpec, OpenApiLockSpec, IoReply
│   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
│   ├── system.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, ChangeClass, RiskCard, RegistryJson, OutputMode
│   └── constants.wire.ts        # Frozen SSOT constants (DIAGNOSTIC_CODES, EXIT_CODES, FROZEN_LIMITS, UNIVERSAL_FLAGS, BANNED_FLAGS, TOKEN_CAGE)
└── test/
    └── protocol.test.ts
```

### 5.2 `packages/sdk` (`@capcli/sdk`)

Depends solely on `@capcli/protocol` (zero external npm dependencies). Pure core across all files except `runner.wire.ts` (which forbids `Bun`, `Date`, `crypto`, `fetch`, `fs`). Sources under `src/` are embedded verbatim into `packages/cli/assets/sdk/` and materialized into user `.capcli/public/sdk/`.

```text
packages/sdk/
├── package.json
├── src/
│   ├── index.ts                 # Exports DSL, schema, JCS, HMAC, runner, and closed types
│   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder); CellBuilder carries `.summary(text: string)` — chainable, emits `summary?: string` into manifest
│   ├── jcs.core.ts              # Strict RFC 8259/8785 parser (zero JSON.parse `any`) + canonical JCS encoder (rejects undefined/NaN/Infinity/BigInt/-0)
│   ├── hmac.core.ts             # Zero-dep pure-TS synchronous SHA-256 + HMAC(permit_id, signal_id, op_seq) for deterministic ctx.uuid()
│   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, modifiers)
│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.doc(text)` modifier required at build (builder throws if absent); `.summary(text)` optional (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
│   ├── resource.core.ts         # Immutable `resource()` builder
│   ├── scenario.core.ts         # Immutable `scenario()` builder
│   ├── dsl.wire.ts              # Public facade constructors/functions composing *.core.ts for index.ts export
│   └── runner.wire.ts           # [console-allowed] Cold stdin->stdout JCS JSON worker harness (`stderr` logs)
└── test/
    ├── jcs.test.ts
    ├── hmac.test.ts
    ├── schema-cell.test.ts
    └── runner.test.ts
```

### 5.3 `packages/engine` (`@capcli/engine`)

Depends strictly on `@capcli/protocol` and `@capcli/sdk`. Owns `capcli.db`, closed JSON Schema validation, `Permit` verification, `View` RO pool, dispatcher/worker execution, `Io` HTTP driver, webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.

```text
packages/engine/
├── package.json
├── src/
│   ├── index.ts
│   ├── store.types.ts           # Table rows: cells, signals, dedup_keys, io_outbox, blobs, blob_refs, bundles, permits, journal, runtime_meta
│   ├── driver.types.ts          # ViewDefinition, ViewEnvelope, IoExecutionResult, WebhookEvent, MirrorHead
│   ├── errors.core.ts           # Typed EngineError subclasses using @capcli/protocol diagnostic/exit SSOT
│   ├── json-schema.core.ts      # Zero-codegen JSON Schema evaluator over closed SchemaNode & JcsValue (`unknown` boundary param allowed)
│   ├── permit.core.ts           # Wildcard rights matcher (`send:`, `view:`, `io:`, `approve:`), scope narrowing, taint propagation, budget math
│   ├── fence.core.ts            # `expected_epoch` & `view_fence` window containment + `@fence-cols` validator
│   ├── privacy.core.ts          # `assertNoVaultLeak`, `redactSecrets`, `synthesizePii` pure transforms
│   ├── view.core.ts             # `:scope_key` param binding, `limit + 1` keyset cursor pagination, pi_sync result_sha256
│   ├── io.core.ts               # `:param` path binding, SSRF IP/RFC1918/link-local guard, rate/quota math, 429 Retry-After backoff
│   ├── webhook.core.ts          # Signature payload canonicalization (`hmac_sha256`, `stripe_v1`, `rfc_standard`, `ed25519`) + JSONPath extraction
│   ├── mirror.core.ts           # S3 object key layout (`head.json`, `base_<gen>.db.zst`, `wal_<gen>/<seq>.chunk`) & canonical SigV4 strings
│   ├── store.wire.ts            # `bun:sqlite` WAL store, PRAGMA drift check, 50ms BEGIN IMMEDIATE txn wrapper, table repos, partial idx_cell_* reconciler; boot-time `CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)` and `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)` (idempotent DDL, no schema-version bump)
│   ├── permit.wire.ts           # SHA-256 `token_hash` auth, `SO_PEERCRED` check, grant/revoke/inspect, Vault resolution from env/secret mounts/host store
│   ├── view.wire.ts             # Dedicated `{ readonly: true }` SQLite pool execution + `prefetch[]` runner
│   ├── worker.wire.ts           # Cold `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js` spawner, SIGKILL timeout, 5 MB egress cap
│   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, RETURNING * priority claim + aging, partition locks, 5-Effect commit + journal, crash sweep, `simulateTurn` export (hydrate state — live cell read or caller override, build `ctx{ts,uuid,scopeKey,taint,corrId,epoch,partitionKey}`, spawn cold worker, schema/transition/rights validate, return `Effect[]` without commit, journal, or budget debit)
│   ├── io.wire.ts               # Hardened `fetch` (`redirect: "manual"`), `at_most_once` pre-persist + mirror flush, `reconcile-io`, leak quarantine/panic
│   ├── webhook.wire.ts          # `Bun.serve` webhook ingress (400/202/401/413/429) + `/metrics` Prometheus exporter
│   ├── blobs.wire.ts            # SQLite `blobs` + `blob_refs` put/get, MIME/10MB whitelist, `strict_blob_isolation`
│   ├── lifecycle.wire.ts        # Single GC/archive owner: tombstones, ephemeral TTL, blob refcounts, DLQ/queue sweep, journal tiering, VACUUM INTO snapshots/restore
│   └── mirror.wire.ts           # Native HTTPS `WalMirror` (`If-Match` head.json CAS, 5s heartbeat, 412 fencing, cold `up` takeover pull)
└── test/
    ├── store-dispatch.test.ts
    ├── fence-permit.test.ts
    ├── view-blobs.test.ts
    ├── io-webhook.test.ts
    ├── privacy-lifecycle.test.ts
    └── mirror.test.ts
```

### 5.4 `packages/governance` (`@capcli/governance`)

Depends on `@capcli/protocol`, `@capcli/sdk`, and `@capcli/engine`. Owns offline `verify` Stages 1–6 + Stage 7 `golden` diff, OpenAPI 3.0/3.1 build-time sync, `pending_applies` repository (writes without bumping `runtime_meta.write_seq`), `apply` cutover matrix, and the 5-denial thrash circuit-breaker.

```text
packages/governance/
├── package.json                 # Includes runtime dependency `"typescript"` for compiler API verification
├── assets/
│   └── ts-lib/                  # [gitignored] Embedded `typescript/lib/lib.(es|decorators)*.d.ts` for `$bunfs`
├── src/
│   ├── index.ts
│   ├── verify.types.ts          # SourceArchive, VerifyReport, VerifyStageResult
│   ├── apply.types.ts           # PendingApplyRow, ApplyResult, OpenApiOpLock
│   ├── ast-purity.core.ts       # TS AST bans, complexity/LOC/message/right/index ceilings, `--slice` check, `--infer-rights`, `fix_hint` patches
│   ├── sql-proof.core.ts        # Zero-dep SQL tokenizer/whitelist (`SELECT`/`WITH` only), `@secret` projection ban, `@volatile` propagation, `:scope_key`/keyset proof
│   ├── contracts.core.ts        # `registry.json` ontology & `contracts.d.ts` emitter, `@ref` reachability, >=0.85 similarity check
│   ├── openapi.core.ts          # OpenAPI 3.0/3.1 JSON validator/dereferencer (rejects Swagger 2.0, XML, `x-*`, `allOf`/`discriminator`; `<= 20` ops)
│   ├── diff.core.ts             # Bundle diff, `golden: true` lock, `change_class x env` gate matrix, Semantic Risk Card, thrash penalty math
│   ├── ts-host.wire.ts          # Loads `assets/ts-lib/` (disk or `$bunfs`), runs `tsc` program against candidate `contracts.d.ts`
│   ├── bundle.wire.ts           # Path-normalized `0700` staging, `Bun.build` pre-bundling (`<= 32 KB`/Cell `.js`), deterministic `bundle_sha256`
│   ├── verify.wire.ts           # Stages 1-7 runner: cold `BUN_BE_BUN=1` determinism, SQL A/B tenant isolation, snapshot upcasters, deterministic scenarios; Stage 1 imports each pre-bundled `cells/<id>.js` (pure module) and emits its `fixtures` export into `registry.json` under `cells.<id>.fixtures[]` (`{ name, golden, schema_ver?, state, message, payload, prefetched, expect_effects }`) — fixtures become registry-resident, no separate artifact
│   ├── openapi.wire.ts          # Explicit HTTPS/file OpenAPI fetcher + SSRF guard for `init resource`
│   ├── apply.wire.ts            # `pending_applies` SQLite repo (no `write_seq` bump), `--stage`, `--approve`/`--reject`, snapshot, out-of-lock upcasters, <50ms swap
│   └── thrash.wire.ts           # Tracks `(permit_id, target, error_code)` denials, deducts penalty budget, sets `permits.paused_until`
└── test/
    ├── ast-purity.test.ts
    ├── sql-proof.test.ts
    ├── verify-stages.test.ts
    ├── openapi.test.ts
    └── apply-thrash.test.ts
```

### 5.5 `packages/cli` (`@capcli/cli`)

Depends on `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, and external `@dyffr/{contracts,codec,viewsig,merkle,cli,mcp}`. Owns `TransportApp`, CLI/MCP adapters, `surface_sync.db`, default operational SQL views, `SKILL.md` generation + Stage 7 Surface conformance, `RpcTransport`, `lstat`/`O_NOFOLLOW` client workspace archival, and the compiled binary entrypoint.

```text
packages/cli/
├── package.json                 # Runtime deps: `@capcli/*` + `@dyffr/{contracts,codec,viewsig,merkle,cli,mcp}`
├── assets/
│   ├── protocol/                # [gitignored] Embedded mirror of `packages/protocol/src/` for `init`/`up` materialization
│   └── sdk/                     # [gitignored] Embedded mirror of `packages/sdk/src/` for `init`/`up` materialization
├── src/
│   ├── index.ts                 # Pure export barrel AND `bun build --compile` target (`dist/capcli`)
│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error` is v2 — no `io_outbox.error_code`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error` is v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback (forwarded to `emit` audit_meta and `inspect --session` / `inspect session:<id>`; Surface never auto-mints); `--within <N>(ms|s|m|h|d)` duration parser; flag applicability validator (`--for`/`--turns` on View targets → `E_BANNED_FLAG`; `--turns` on `<corr>` → `E_BANNED_FLAG`; `@dyffr` Baseline/View flags on registry-drill targets ignored, no `_sync` framing)
│   ├── default-views.core.ts    # Surface-shipped SQL: `subsequences` (sole default — `overview`, `diagnostic_trace`, `primitive_failures`, `primitive_cost` folded into `status --caps` / `inspect <cell>` / `inspect <turn_id>` projections over registry × live state × journal)
│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `summarizeCoverage(permit, cellRegistryEntry)` (message `covered` iff require_right ⊆ permit.rights (wildcard `.*`); require_clean → permit.taint === 'clean'; permit.scope_key === '*' OR === signal.scope_key; subscribes excluded) → `{ covered: string[]; missing: { msg, missing_right }[]; total }`, `projectCaps` (per-cell `can_invoke` from `summarizeCoverage`; resource line gains `ambiguous` count only — `last_error` deferred to v2), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; cells with no `status` field in state schema render `transitions: not applicable`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit = 20 }); cap 200`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)` (returns `{ static, ambiguous }` — no `last_error`), `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects, would_deny)` → `FixtureDryRunResult`, `projectDryRunOutcome(effects, would_deny)` → `{ effects, would_deny, match? }`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on the `{ readonly: true }` pool for live counts (`cells`), `permits` (current permit for `can_invoke`; `--for <permit_id>` override — authz: own permit always, other requires caller `principal === 'human'`, else `E_SCOPE_DENIED`), `io_outbox` (`inspect resource:<id>` — `ambiguous` count only), `journal` filtered by `cell_type` + `outcome = 'committed'` (observed transitions read from `journal.state_diff_json`'s `before.status` / `after.status` pair; uses `idx_journal_cell_ingest`), `journal` by `cell_type` + optional `ingest_ts > now - within` + optional `outcome` (`--turns`, default limit 20, cap 200, uses `idx_journal_cell_ingest`), `journal` by `audit_meta_json.session_id` or `permit_id` (`inspect --session <id>`, `inspect <permit_id> --turns`); discovery projections are not user-authored Views; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
│   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
│   ├── sync-cache.core.ts        # EntityPolicyConfig compilation from RegistryViewEntry.columns, ScopeMetadata, stale-baseline invalidation
│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [io ok/err] [ambiguous N] [last_error]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`/`last_error`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
│   ├── scaffold.core.ts         # `init scaffold` & `--from-corr` (with `synthesizePii`) -> Cell/Scenario/Fixture/Mock, `init resource` emitter
│   ├── skill.core.ts            # `<= 30`-line `SKILL.md` generator & drift detector
│   ├── sync-cache.wire.ts       # `surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `read_epoch`/`active_bundle_sha` invalidation
│   ├── dyffr.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to `@dyffr/cli` `serveCli`
│   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console); registers 8 tools 1:1 with verb surface — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb via `arguments`; `init`/`up`/`down` CLI-only; token cage and `TransportErrorPayload` identical over MCP
│   ├── archive.wire.ts          # Client `lstat`/`O_NOFOLLOW` walk (rejects symlinks/hardlinks/escapes), `@file.json`/`@blob:` resolver, `--bundle-out`/`backup` writers
│   ├── rpc.wire.ts              # `RpcTransport` client & Daemon RPC listeners (`unix://` + `SO_PEERCRED`, `ssh://`, mTLS/bearer `https://`)
│   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`, every fixture carrying `expect_effects`, `.summary()` values when declared `≤ 60` chars and non-empty, `CAPCLI_SESSION` env precedence honored)
│   ├── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice` + optional `--session <id>`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>|permit_id|session:<id>> --session [--for <permit_id>] [--turns [--within <dur>] [--outcome <o>] [--limit N]]`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]` — `--session` falls back to `CAPCLI_SESSION`; `--dry-run --fixture` returns `FixtureDryRunResult`; `inspect <permit_id>` delegates to `permit inspect`; `inspect session:<id>` aggregates journal) + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
│   └── channel.wire.ts          # [console-allowed] Stdout/stderr writer + standalone compiled binary CLI runner
└── test/
    ├── flags-cage.test.ts
    ├── sync-cache.test.ts
    ├── scaffold-skill.test.ts
    ├── dyffr-mcp.test.ts
    ├── archive-rpc.test.ts
    └── cli-e2e.test.ts
```

---

## 6. Build, Asset Embedding & Single-Binary Execution Mechanics

```text
scripts/build-packages.ts
  1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
       packages/protocol -> packages/sdk -> packages/engine -> packages/governance -> packages/cli
  2. Embed static build-time assets:
       packages/protocol/src/**/*                       -> packages/cli/assets/protocol/
       packages/sdk/src/**/*                            -> packages/cli/assets/sdk/
       node_modules/typescript/lib/lib.(es|decorators)* -> packages/governance/assets/ts-lib/
  3. `bun build packages/cli/src/index.ts --compile --outfile dist/capcli`
```

1. **Dual-mode single binary (`dist/capcli`):**
   - Normal CLI/Daemon invocation executes `packages/cli/src/index.ts` -> `channel.wire.ts` (`packages/cli/src/index.ts` remains a pure export barrel to satisfy `layer-contracts.ts`; `channel.wire.ts` executes CLI dispatch when `import.meta.path` resolves inside `$bunfs` and `process.env.BUN_BE_BUN !== "1"`).
   - Cold Cell turn execution inside `worker.wire.ts` spawns `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, causing the embedded Bun binary to execute the pre-bundled pure `.js` Cell (which imports bundled `runner.wire.ts`) without requiring an external `bun` installation or loading host CLI/Engine code.
2. **Reproducibility & CI verification (`ci.yml`):**
   - Two consecutive `bun run build && bun run compile` passes must produce identical SHA-256 across all `packages/*/dist/**/*` + `dist/capcli`.
   - Compiled binary size must be `< 160 MiB` (`167772160` bytes), leave `git status --porcelain` empty, emit exit `1` + JSON diagnostic on stderr for invalid flags, and pass `init --seed`, `verify`, `status --format json` with minimal `PATH="/usr/bin:/bin"`.

---

## 7. Runtime User Workspace & Daemon State Boundary

User projects stay free of `node_modules/` and separate agent-writable source from daemon-owned runtime state (`CAPCLI_STATE_DIR`, defaulting to `./.capcli`):

```text
user-project/
├── .capcli-root                       # instance_id UUID, optional mirror URI (`none|s3://...`), endpoint profile
├── system.manifest                    # Portable limits, capcli_version pin, blob MIME/size rules
├── tsconfig.json                      # Generated (`exactOptionalPropertyTypes: true`), resolves worktree -> public/sdk
├── SKILL.md                           # Generated <=30-line bootstrap card (verified by Stage 7)
├── lib/*.ts                           # [lazy] Pure shared helpers (`<= 300` LOC/file, `<= 1,500` total LOC)
├── cells/<id>.ts | cells/<id>/        # [lazy] Single-file or flat Cell (`index.ts`, `src/`, `fixtures/`; never nested)
├── resources/<id>.ts                  # [lazy] Typed `resource()` Io spec + OpenAPI lock + sim mocks
├── views/*.sql                        # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`); default `subsequences` ships from Surface — discovery flows through `status --caps` and `inspect <cell>`, not default views
├── scenarios/*.ts                     # [lazy] Deterministic E2E tests (`advanceClockMs`, `mockIo`, `injectWebhook`)
└── .capcli/                           # .gitignore'd; relocatable via CAPCLI_STATE_DIR
    ├── private/                       # 0700 capcli:capcli (UNREADABLE by agent UID)
    │   ├── instance.json              # Deployment-local env, endpoints, sim mode, workers, mirror_sync
    │   ├── capcli.db                  # Single SQLite WAL DB (state + blobs + bundles + permits + journal + pending_applies)
    │   ├── keys/                      # root.key, agent.key, dyffr_hmac.key
    │   ├── snapshots/                 # Pre-apply VACUUM INTO `snap_apply_<ts>_<sha>.db`
    │   └── archive/                   # Cold sealed journal `journal_<from>_<to>.sqlite.zst`
    ├── public/                        # 0755 capcli:capcli (RO to agent UID; `capcli.sock` 0666)
    │   ├── bundles/<bundle_sha256>/   # Ephemeral hydrated cache (`registry.json`, pre-bundled `cells/*.js`, `contracts.d.ts`)
    │   ├── protocol/                  # Materialized `@capcli/protocol` sources
    │   ├── sdk/                       # Materialized `@capcli/sdk` sources + promoted `contracts.d.ts`
    │   └── capcli.sock                # Local `unix://` RPC socket
    └── worktree/                      # Agent-local slice/sync state (`protocol/`, `sdk/`, local `contracts.d.ts`, `surface_sync.db`)
```

---

## 8. Immediate Alignment Checklist Against Current Repo State

Before scaffolding `packages/*`, these exact gaps exist in the root repository configuration:

1. **Resolved external `@dyffr/*` layout:** `@dyffr/{contracts,codec,viewsig,merkle,cli,mcp}` are wired as external `packages/cli` dependencies (version ranges matching `dyffr#qa`, materialized into `node_modules/@dyffr/*` via the post-install sync); the forked `packages/{codec,dyffr-cli,mcp,merkle,viewsig}` workspaces are deleted, and `scripts/build-packages.ts` builds only `protocol -> sdk -> engine -> governance -> cli`.
2. **`knip.json` runtime check:** Once `packages/cli/src/dyffr.wire.ts` imports `@dyffr/contracts` natively, verify `knip --no-progress` reports zero unused dependencies without adding non-scaffold entries to `knip.json` `ignore`.
