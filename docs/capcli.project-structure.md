# `capcli` — Production Project Structure

Canonical repository layout, package DAG, intra-package FCIS layer rules, gate invariants, build/compile pipeline, and runtime workspace topology. Derived directly from `scripts/gate/`, `scripts/build-packages.wire.ts`, `biome.json`, `tsconfig.base.json`, `knip.json`, `.jscpd.json`, `bunfig.toml`, `.github/workflows/ci.yml`, and `docs/capcli.architecture.md`.

---

## 1. Repository Root Topology

```text
capcli/
├── .githooks/
│   └── pre-commit                 # Runs `bun run lint` + `bun run typecheck`
├── .github/
│   ├── actions/setup-bun/
│   │   └── action.yml             # Pins Bun 1.4.4, caches ~/.bun/install/cache, runs `bun install --frozen-lockfile`
│   ├── workflows/
│   │   └── ci.yml                 # main+dev: gate -> cross-OS test (ubuntu, macos) -> build + verify:pack + compile/smoke
│   └── CODEOWNERS                 # Mandatory @maintainers review on configs, packages, scripts, .github, docs
├── docs/
│   ├── capcli.architecture.md     # Canonical v1.0 runtime & primitive spec
│   ├── capcli.demo.md             # Reference E2E escrow workspace & 12-verb walkthrough
│   ├── capcli.project-structure.md # This document
│   ├── package-graph.md           # GENERATED packages/deps/file counts/DiagnosticCode table (scripts/gate/package-graph.wire.ts)
│   └── examples/escrow.md         # Escrow example-application rules (not platform law)
├── packages/                      # 11 workspaces (zero Rust/native deps; DAG: protocol -> runtime -> sdk -> wire -> engine -> io-server -> sql-view-server -> governance -> surface -> client -> cli)
│   ├── protocol/                  # @capcli/protocol (0 deps, pure; Node >=18 + Bun >=1.4.4)
│   ├── runtime/                   # @capcli/runtime (protocol only; sole node:*/bun:* owner)
│   ├── sdk/                       # @capcli/sdk (protocol only; 6-interface Eden contracts + cell DSL + s.opaque/.meta)
│   ├── wire/                      # @capcli/wire (protocol only, ~150 LOC; IPC framing + log.snapshot/tail + atomic cursor + query/health; Node >=18 + Bun >=1.4.4)
│   ├── engine/                    # @capcli/engine (protocol+runtime; capcli-k kernel only — zero IO/HTTP/vault/SQL-view pool)
│   ├── io-server/                 # @capcli/io-server (protocol+runtime+wire; sole vault.key owner, HTTP/SSRF, webhooks, /metrics)
│   ├── sql-view-server/           # @capcli/sql-view-server (protocol+runtime+wire; RO SQLite View pool, sole Cell.prefetch[] backend)
│   ├── governance/                # @capcli/governance (protocol+runtime+engine+typescript; governance embedded in the daemon, daemon-side bundle-signing.key, assets/ts-lib shipped)
│   ├── surface/                   # @capcli/surface (protocol+runtime+engine+governance+sdk+@dyffr/*; daemon surface, assets/{protocol,sdk} shipped)
│   ├── client/                    # @capcli/client (protocol+runtime+@dyffr/contracts; parser/RPC/MCP/formatters)
│   └── cli/                       # @capcli/cli (protocol+runtime+client+surface+io-server+sql-view-server, zero @dyffr; multi-call bins)
├── scripts/
│   ├── gate/                      # Static AST, type, layer, purity, test, and scaffold gate modules
│   │   ├── boundaries.core.ts     # DAG, cross-package, asset, wire, and pure-global boundaries
│   │   ├── comments.wire.ts       # Comment ban, shebang scope, standalone-string ban, JSON validity
│   │   ├── law-checks.core.ts     # §0 law: reflection bans, never/object types, clock law, governance bumpWriteSeq ban, dyffr-free packages, table-owner wire -> runtime SqliteSession only, types zero-runtime
│   │   ├── package-graph.wire.ts  # Generates docs/package-graph.md from package.json + AST + protocol diagnostics
│   │   ├── layer-contracts.core.ts # Pure index barrels, anti-alias, anti-reexport, anti-passthrough checks
│   │   ├── layers.core.ts         # File-suffix whitelist, file-role naming (index/types/core/adapter/wire), table-owner rule, §0.1 import matrix
│   │   ├── pure-checks.core.ts    # Immutability, zero module state, anti-branch-chain, anti-multi-file-switch
│   │   ├── quality-checks.core.ts # Complexity/fan-out ceilings (no LOC/param caps), concise arrows, security sinks, SSOT, no stubs
│   │   ├── scaffolds.wire.ts      # package.json dep/scaffold validation, import cycle detection
│   │   ├── test-checks.core.ts    # Anti-mock, anti-skip, anti-shallow/tautological test checks
│   │   ├── type-checks.core.ts    # Zero any (unknown allowed with narrowing), zero non-const casts/!, zero floating promises
│   │   ├── type-core.core.ts      # Explicit-any type-node walker + declaration-name guard
│   │   └── types.core.ts          # Closed allowlists/denylists and package graph invariants
│   ├── build-packages.wire.ts     # Topological ESM + .d.ts build + shipped assets emitter
│   ├── verify-pack.wire.ts        # Packs all packages; smoke-installs tarballs outside the monorepo
│   ├── gate.wire.ts               # Gate runner (`bun run gate`; `--strict`, `--full`)
│   ├── shared.wire.ts             # Shared tsconfig.base.json parser
│   ├── test-invariants.wire.ts    # `deepFreeze`, `withTempDir`, `assertIdempotent`, `assertRoundTrip`
│   └── test-preload.wire.ts       # Sets TZ=UTC; fails exit if cwd, process.env, or tmpdir leaks
├── .gitattributes                 # Enforces LF line endings
├── .gitignore                     # Ignores node_modules/, dist/, coverage/, .capcli/, packages/*/assets/
├── .jscpd.json                    # Zero-tolerance copy-paste threshold (minTokens=50, minLines=5, non-test code)
├── biome.json                     # Formatting (width=140, 2 spaces) & strict lint (`noExplicitAny`, `noConsoleLog`, etc.)
├── bun.lock                       # Frozen Bun lockfile
├── bunfig.toml                    # `coverage=true`, `coverageThreshold=0.90`, `timeout=15000`, test-preload
├── knip.json                      # Dead-file/export/dep detector anchored on `packages/*/src/index.ts` & scripts
├── package.json                   # Workspace root scripts (`lint`, `gate`, `typecheck`, `test`, `build`, `verify:pack`, `compile`, `ci`)
├── README.md                      # Package/bin/security/CI final-state summary
└── tsconfig.base.json             # `strict`, `isolatedDeclarations`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`
```

---

## 2. Package Dependency DAG & Bans

### Allowed Workspace Graph (Strict Acyclic)

| Package | Workspace Name | Allowed `@capcli/*` & `@dyffr/*` Dependencies | External Runtime Allowances |
|---|---|---|---|
| `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files); Node `>=18` + Bun `>=1.4.4` |
| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Owns the six Eden augmentation interfaces (`contracts.types.ts`, incl. `ExternalViews`); zero external npm deps; `tsconfig.worker.json` compiles the worker entry with `types: []` |
| `packages/runtime` | `@capcli/runtime` | `@capcli/protocol` | Bun only; **sole `node:*`/`bun:*` owner** — only `src/*.adapter.ts` may import builtins, `bun:sqlite` only in `sqlite.adapter.ts` |
| `packages/wire` | `@capcli/wire` | `@capcli/protocol` | Zero external deps; Node `>=18` + Bun `>=1.4.4` (sibling Rust crate `capcli-wire` lives outside `packages/*`) |
| `packages/ext-sdk` | `@capcli/ext-sdk` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/wire` | Strict leaf: imported by zero of the other eleven packages (gate-enforced; profile payloads under `packages/surface/assets-src/profiles/` are the sole in-repo import surface); zero `node:*`/`bun:*`/`dyffr`/`cbor`/`blake3`; Node `>=18` + Bun `>=1.4.4`; exports `.` and `./test` |
| `packages/client` | `@capcli/client` | `@capcli/protocol`, `@capcli/runtime`, `@dyffr/contracts` | Bun only; no engine/governance/surface/sdk/typescript/`bun:sqlite` |
| `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/runtime` | Zero direct `node:*`/`bun:*`; all I/O via `@capcli/runtime` adapters; Bun only |
| `packages/io-server` | `@capcli/io-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Sole `vault.key` owner; HTTP/SSRF/webhooks via `@capcli/runtime` only; zero `capcli.db` write handle; Bun only |
| `packages/sql-view-server` | `@capcli/sql-view-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Opens `capcli.db` `{ readonly: true }` only via `@capcli/runtime`; Bun only |
| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine` | `typescript@5.9.3` exact-pinned + `assets/ts-lib/` (sha256 manifest); zero direct `node:*`; Bun only |
| `packages/surface` | `@capcli/surface` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk`, `@dyffr/{codec,contracts,merkle,viewsig}` | The `@dyffr` sync edge; zero direct `node:*`/`bun:sqlite`; Bun only |
| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/client`, `@capcli/surface`, `@capcli/io-server`, `@capcli/sql-view-server` | Zero `@dyffr`, zero `node:*`/`bun:*`; multi-call `capcli` (`__svc io\|view\|surface`; governance embedded in the daemon, no gov-server peer) + thin `capcli-remote`; Bun only |

All packages: version `1.0.0`, `publishConfig.access: public`, repository `capcli/capcli`, `files: dist + src` (+ `assets` governance/surface), `prepack` rebuilds the package via `scripts/build-packages.wire.ts` when present in the monorepo and is a no-op in an installed tree, exports `bun`→`src` / `default`→bundled ESM `dist` / `types`→`dist` d.ts (NodeNext specifiers); `@capcli/sdk` `worker` condition → `dist/worker.wire.js`. `@dyffr/*` exact-pinned `1.0.0` external scope, isolated to `surface` (`@dyffr/{codec,contracts,merkle,viewsig}`) and `client` (`@dyffr/contracts`); augmentable app contracts live in `@capcli/sdk` and are shadowed by generated `contracts.d.ts` (`declare module "@capcli/sdk"`), distinct from `@dyffr/contracts` (transport/codec). Generated counts/graph: `docs/package-graph.md`. No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision.

### Hard Dependency & API Bans (Enforced by `scripts/gate/`)

1. **Zero `dyffr` leakage into core layers:** `protocol`, `runtime`, `sdk`, `wire`, `ext-sdk`, `engine`, `io-server`, `sql-view-server`, `governance` fail gate on any `dyffr` identifier/string in `src/` (not just imports), plus `cbor*`/`blake3*` dependencies; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`. Only `surface` + `client` may touch `@dyffr/*`; `cli` holds zero `@dyffr`.
2. **Zero stateful `@dyffr` polyfills:** `@capcli/surface`/`@capcli/client`/`@capcli/cli` fail gate on `@dyffr/store*`, `@dyffr/wal`, or `@dyffr/gate` (Engine owns SQLite durability and `deliver_at`).
3. **Subpath & self-import ban:** `@capcli/<pkg>/<subpath>` and self-package imports are forbidden; import only package root (`@capcli/<pkg>`).
4. **Cross-package relative path ban:** Relative imports escaping `packages/<pkg>/` are forbidden.
5. **Native-first bans (`BANNED_NPM_DEPS` & `NATIVE_REPLACED_NODE_IMPORTS`):**
   - Builtin confinement (`io-owner`): `node:*`/`bun:*` (and bare builtin equivalents) may be imported **only** by `packages/runtime/src/*.adapter.ts`; `bun:sqlite` only by `runtime/src/sqlite.adapter.ts`. Native-first additionally bans `node:buffer`/`node:child_process` (and bare equivalents) even there — use `Bun.spawn`, `Uint8Array`, `Bun.zstdCompressSync` via the owning runtime adapter.
   - Banned npm packages: `better-sqlite3`, `sqlite3`, `uuid`, `nanoid`, `axios`, `node-fetch`, `got`, `undici`, `ws`, `express`, `fastify`, `hono`, `koa`, `commander`, `yargs`, `minimist`, `dotenv`, `fs-extra`, `glob`, `fast-glob`, `rimraf`, `mkdirp`, `chokidar`, `lodash*`, `underscore`, `moment`, `dayjs`, `date-fns`, `chalk`, `kleur`, `ora`, `@aws-sdk/client-s3`, `redis`, `ioredis`.

---

## 3. Intra-Package FCIS Star Topology & File Roles

The gate enforces a repo-wide file-suffix whitelist; any file outside it hard-fails. Canonical suffixes: package `src/` is `index.ts` plus `*.types.ts` / `*.core.ts` / `*.adapter.ts` / `*.wire.ts`; tests are `*.test.ts`; `scripts/` are `*.wire.ts` (entrypoints/orchestration), `*.core.ts` (pure), `*.types.ts`; examples keep entity-id stems at `cells/<id>.ts`, `cells/<id>/index.ts`, `resources/<id>.ts`, `contracts/views/<id>.ts`, `scenarios/<name>.ts`, with `lib/*.core.ts`, `server/*.wire.ts`, directory-cell `src/*.core.ts` and `fixtures/*.core.ts`, `contracts.d.ts`, `views/*.sql`, `e2e.sh`; shipped SDK assets-src example is `*.cell.ts`. Comments are banned in code and config everywhere (gate hard-fails); only shebangs and functional directives survive. Every non-test file under `packages/*/src/` **must** match exactly one of four strict suffixes (plus the `index.ts` barrel), enforced by `scripts/gate/layers.core.ts` and `scripts/gate/layer-contracts.core.ts`:

```text
packages/<pkg>/
├── package.json              # Must NOT carry `capcliScaffold: true` in production (`--strict` rejects)
├── src/
│   ├── index.ts              # [index] Pure export barrel ONLY
│   ├── *.types.ts            # [types] Closed TS types/interfaces/type-aliases ONLY
│   ├── *.core.ts             # [core]  Pure stateless functional leaves ONLY
│   ├── *.adapter.ts          # [adapter] Capability leaf; node:*/bun:* ONLY inside packages/runtime/src/*.adapter.ts
│   └── *.wire.ts             # [wire]    Composition/orchestration shell (types+core+adapter+wire); zero raw node:*/bun:*; SQLite table owners live here under the table-owner rule
├── test/
│   └── *.test.ts             # Unit/integration tests (isolated from src/ so build/assets never bundle tests)
├── assets/                   # [gitignored] Build-emitted shipped assets (governance/assets/ts-lib, surface/assets/{protocol,sdk})
└── dist/                     # [gitignored] Built ESM bundle + .d.ts declarations
```

### Why Tests Live in `packages/<pkg>/test/*.test.ts` (Never `src/*.test.ts`)

1. `scripts/build-packages.wire.ts` recursively copies `packages/{protocol,sdk}/src/` into `packages/surface/assets/{protocol,sdk}/` — placing tests in `src/` would ship test files in surface assets and materialize them into user workspaces.
2. `scripts/build-packages.wire.ts` recursively runs `tsc --emitDeclarationOnly` over all `.ts` files under `packages/*/src/` — placing tests in `src/` would pollute `packages/*/dist/` with test `.d.ts` files.
3. `tsconfig.base.json`, `knip.json`, and `scripts/gate.wire.ts` (`isTestPath`) fully include `packages/<pkg>/test/*.test.ts`.

### Intra-Package Import & Export Matrix

| Source Role | Allowed Local Product Imports | Statement / Export Rules | Purity Enforcement |
|---|---|---|---|
| `src/index.ts` (`index`) | `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.wire.ts` | **ONLY** `ExportDeclaration` re-exporting the public API. Zero `export *`, zero suffix-laundering aliases. Direct `*.core.ts`/`*.adapter.ts`/`*.wire.ts` exports are allowed (no index→core wrapper requirement). | Pure barrel only |
| `*.types.ts` (`types`) | `*.types.ts` | Zero `export ... from`, zero aliases, zero pass-through `type A = B` / `interface A extends B {}`. | Pure in `@capcli/protocol` & `@capcli/sdk`; types-only everywhere |
| `*.core.ts` (`core`) | `*.types.ts`, sibling `*.core.ts` | Cannot import `*.adapter.ts` or `*.wire.ts`. Must be reachable from `src/index.ts` via `valueEdges`. | Full purity (`pure-core-zero-io`, `pure-immutability`, `pure-no-module-state`) |
| `*.adapter.ts` (`adapter`) | `*.types.ts` **ONLY** (local) | No `*.core.ts`/`*.wire.ts`/sibling `*.adapter.ts` imports — composition promotes to `*.wire.ts`. `node:*`/`bun:*` allowed **only** in `packages/runtime/src/*.adapter.ts`; adapters elsewhere route I/O through `@capcli/runtime` and hold zero env/auth policy, schema decoding, or formatting. | Capability leaf; zero business logic |
| `*.wire.ts` (`wire`) | `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.wire.ts` | Composes `*.core.ts` + `*.adapter.ts` into exported symbols (cannot re-export imported identifiers directly or alias via `const x = imp`). Must be reachable from `src/index.ts`. | Zero raw I/O (`wire-zero-io`); zero module state |
| Table-owner `*.wire.ts` (named table-owner rule) | `*.types.ts`, `*.core.ts` **ONLY** (local) | SQLite table owner. Cross-package: `{ SqliteSession }` from `@capcli/runtime` only. Zero `bun:sqlite`, zero `nowMs()` (explicit `nowMs: number`), zero presentation DTOs/registry parsing/cross-table governance. `governance` table owners never call `bumpWriteSeq`. | Table owner |

### Critical `*.core.ts` Coding Constraints

1. **Same-function mutation only (`pure-immutability`):** A `*.core.ts` helper cannot mutate an array/map passed via parameter or captured from an outer function closure (e.g., nested AST visitor `walk(node)` doing `out.push(...)` fails). Use iterative `while (stack.length > 0)` loops with local `const out = []` or pure array spreads/returns.
2. **Zero `JSON.parse()` `any` leakage, `unknown` allowed:** Boundary inputs enter as `unknown` anywhere and are narrowed explicitly (protocol `decode.core.ts` decoders) into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts. Reflection smuggling is banned instead: `applyWithArg`, `ownPropValue`, `createWithDescriptors`, `(x: never) =>` parameters, `JcsValue | object` / bare `object` types, and `as any` fail gate (`law-checks.core.ts`, `type-checks.core.ts`).

---

## 4. Hard Code, Type, Test & CI Ceilings

| Dimension | Hard Limit / Rule | Enforcer |
|---|---|---|
| **Comments** | Banned everywhere in code and config; gate hard-fails. Only shebangs (bin entry files) and functional directives survive. Standalone string statements banned; JSON must parse | `scripts/gate/comments.wire.ts` |
| **File suffixes** | Repo-wide whitelist, gate hard-fails outside it: package `src/` `index.ts` + `*.types/core/adapter/wire.ts`; tests `*.test.ts`; `scripts/` `*.wire.ts` (entrypoints/orchestration) / `*.core.ts` (pure) / `*.types.ts`; examples entity-id stems `cells/<id>.ts`, `cells/<id>/index.ts`, `resources/<id>.ts`, `contracts/views/<id>.ts`, `scenarios/<name>.ts` plus `lib/*.core.ts`, `server/*.wire.ts`, directory-cell `src/*.core.ts` / `fixtures/*.core.ts`, `contracts.d.ts`, `views/*.sql`, `e2e.sh`; assets-src example `*.cell.ts` | `scripts/gate/layers.core.ts` |
| **Complexity (no LOC/param caps)** | Cohesion over line counts: no file/function LOC caps, no param caps. Kept: `≤ 12` branches/function; `≤ 10` local imports/file; `≤ 36` exports per `*.core.ts`; no `4+` `if/else-if` chains; no discriminated-union `switch` duplicated across `2+` files | `quality-checks.core.ts`, `layer-contracts.core.ts`, `pure-checks.core.ts` |
| **Control flow hygiene** | Concise arrows (`x => expr`, no `{ return expr; }`); no nested ternaries; no redundant `else` after `return`/`throw`; no single-use var immediately returned | `quality-checks.core.ts` |
| **Type strictness** | Zero `any` (explicit, implicit/semantic, `as any`); `unknown` allowed with explicit narrowing; zero `(x: never) =>`, zero bare `object` types, zero reflection helpers; zero `as` casts (except `as const`); zero `!`; zero floating Promises; one `tsconfig.base.json` extended by all 8 packages (+ `sdk/tsconfig.worker.json`, `types: []`) | `type-checks.core.ts`, `law-checks.core.ts`, `biome.json`, `tsconfig.base.json` |
| **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `packages/protocol/src/` | `quality-checks.core.ts` |
| **Console / stdout / IO globals** | `console`/`process.stdout`/`Bun.stdout` allowed only in `packages/sdk/src/stdio.adapter.ts` + `packages/runtime/src/terminal.adapter.ts` (plus `scripts/`). IO globals (`process`, `Date`, `fetch`, `console`, timers, `Bun`, `Math.random`, …) are forbidden in all product `src/` except `packages/runtime/src/*.adapter.ts` (narrow exceptions: `sdk/src/stdio.adapter.ts` + `cli/src/argv.adapter.ts` may read `process`; `process.argv` sole owner is `cli/src/argv.adapter.ts`). Clock law: only top-level `*.wire.ts` entrypoints call `nowMs()`; inner wire (incl. table owners) requires explicit `nowMs: number` | `biome.json`, `quality-checks.core.ts`, `boundaries.core.ts`, `law-checks.core.ts` |
| **Stubs & dead code** | Zero `TODO`/`FIXME`/`HACK`/`not implemented`; zero empty/trivial stub returns; zero circular imports; zero unused exports/files (`knip`); zero copy-paste `≥ 50` tokens / `≥ 5` lines (`jscpd`) | `quality-checks.core.ts`, `scaffolds.wire.ts`, `knip`, `jscpd` |
| **Tests** | Coverage threshold `0.90` in `bunfig.toml` (ratchet prevents reduction in PRs), enforced on aggregate functions and lines by `scripts/test.wire.ts` with the per-file table printed in full; zero `mock`/`spyOn`/`mock.module`; zero `.skip`/`.todo`/`.only`; zero weak matchers (`toBeDefined`, `toBeTruthy`, `toBeFalsy`, `toBeTypeOf`); zero literal/tautological `expect()`; zero `cwd`/`env`/`tmpdir` leaks | `test-checks.core.ts`, `test-preload.wire.ts`, `ci.yml` |
| **API stability** | Zero `export ... (V2\|Legacy\|Old\|Compat)` additions in `packages/*/src/**/*.ts` | `ci.yml` |

---

## 5. Production Package Layout (File-by-File Map)

File counts, declared dependencies, AST import edges, and the `DiagnosticCode` table are generated in `docs/package-graph.md` (`bun run scripts/gate/package-graph.wire.ts`) — never hand-typed here. All 8 packages extend `tsconfig.base.json` (`isolatedDeclarations: true`); `sdk` adds `tsconfig.worker.json` (`types: []`). Trees below list canonical module groups, not exhaustive inventories.

### 5.1 `packages/protocol` (`@capcli/protocol`)

Zero dependencies. 100% pure across all `src/` files (including `*.wire.ts`). Single source of truth for shared primitive contracts, interfaces, types, and frozen constants consumed by all workspace packages; shipped in `packages/surface/assets/protocol/`. Node `>=18` + Bun `>=1.4.4`.

```text
packages/protocol/
├── package.json
├── src/
│   ├── index.ts                 # Pure export barrel
│   ├── wire.types.ts            # DiagnosticCode/Domain/ExitCode (SSOT), Envelope, Affordance, Effect (5), Signal (17), JcsValue, TurnEnvelope/Result
│   ├── schema.types.ts          # SchemaNode AST, phantom TS carriers, @pii/@secret/@volatile/@noise/@ref/index/doc metadata
│   ├── cell.types.ts            # CellManifest, CellContext, TurnHandler, Upcaster, Fixture, Transition, ViewFenceSpec
│   ├── resource.types.ts        # ResourceSpec, EndpointRef, VaultRef, HttpOpSpec, WebhookSpec, OpenApiLockSpec, IoReply
│   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
│   ├── system.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, ChangeClass, RiskCard, RegistryJson, OutputMode
│   ├── ipc.types.ts             # Uniform capability IPC frames (log.snapshot/tail, outbox.claim/complete, bundle.swap, server.register, query.route, E_CURSOR_EXPIRED)
│   └── constants.wire.ts        # Frozen SSOT constants (44 DIAGNOSTIC_CODES incl. E_CURSOR_EXPIRED, EXIT_CODES, FROZEN_LIMITS, UNIVERSAL_FLAGS, BANNED_FLAGS, TOKEN_CAGE incl. SKILL_MD=500)
└── test/
    └── protocol.test.ts
```

### 5.2 `packages/runtime` (`@capcli/runtime`)

Depends on `@capcli/protocol` only. Sole owner of `node:*`/`bun:*`: `fs.adapter.ts` (atomic writes with mandatory `open(..., mode)`, confined I/O, `walkDir`), `crypto.adapter.ts`, `compress.adapter.ts`, `sqlite.adapter.ts` (sole `bun:sqlite`), `http-client.adapter.ts` (DNS + IP-pinned egress), `http-server.adapter.ts` + `http-server.wire.ts`, `socket.adapter.ts` (`unix://` `0700` dir + `SO_PEERCRED` on POSIX; Named Pipe + owner DACL on Windows), `sandbox.adapter.ts` (`bwrap`/`sandbox-exec`/restricted token + `rlimit`/Job Object hooks), `path.adapter.ts`, `module-loader.adapter.ts` (sole `node:module`/`node:url`), `process.adapter.ts`, `env.adapter.ts`, `stream.adapter.ts`, `terminal.adapter.ts`, `tls.adapter.ts`, plus `manifest-anchor.wire.ts`, `archive.wire.ts`, `blob-source.wire.ts`, `worktree.wire.ts`. Zero raw builtin re-exports; zero `adapter -> core`/`adapter -> adapter` imports.

### 5.3 `packages/sdk` (`@capcli/sdk`)

Depends on `@capcli/protocol` only (zero external npm dependencies). Owns the six Eden augmentation interfaces in `contracts.types.ts` (+ `ExternalViews`, shadowed by generated `contracts.d.ts`). Pure core across all `*.core.ts`; worker stdio isolated to `stdio.adapter.ts` (`console`-allowed). Sources under `src/` ship verbatim in `packages/surface/assets/sdk/` and materialize into user `.capcli/public/sdk/`.

```text
packages/sdk/
├── package.json
├── src/
│   ├── index.ts                 # Exports DSL, schema, JCS, HMAC, runner, and closed types
│   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder); CellBuilder carries `.summary(text: string)` — chainable, emits `summary?: string` into manifest
│   ├── jcs.core.ts              # Strict RFC 8259/8785 parser (zero JSON.parse `any`) + canonical JCS encoder (rejects undefined/NaN/Infinity/BigInt/-0)
│   ├── crypto.adapter.ts        # Bun.CryptoHasher HMAC-SHA256 leaf for deterministic ctx.uuid()
│   ├── stdio.adapter.ts         # [console-allowed] Cold stdin->stdout JCS JSON I/O leaf (stderr logs)
│   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, s.opaque, .meta(k, v), modifiers)
│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.doc(text)` modifier required at build (builder throws if absent); `.summary(text)` optional (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
│   ├── resource.core.ts         # Immutable `resource()` builder
│   ├── scenario.core.ts         # Immutable `scenario()` builder
│   ├── dsl.wire.ts              # Public facade constructors/functions composing *.core.ts for index.ts export
│   └── runner.wire.ts           # Cold worker harness composing stdio.adapter.ts + crypto.adapter.ts (zero raw I/O)
└── test/
    ├── jcs.test.ts
    ├── hmac.test.ts
    ├── schema-cell.test.ts
    └── runner.test.ts
```

### 5.4 `packages/wire` (`@capcli/wire`)

Depends on `@capcli/protocol` only (~150 LOC, zero external deps; Node `>=18` + Bun `>=1.4.4`; sibling Rust crate `capcli-wire` lives outside `packages/*`).

```text
packages/wire/
├── package.json
├── src/
│   ├── index.ts                 # Pure export barrel
│   ├── frame.core.ts            # Length-prefixed JSON/CBOR frame codec + CAPCLI_CHAN_TOKEN constant-time check
│   ├── cursor.core.ts           # Atomic cursor (tmp -> fsync -> rename) + quarantine.ndjson record helpers
│   └── client.wire.ts           # log.snapshot/log.tail pull loop, E_CURSOR_EXPIRED hook, server.register, query/health dispatch
└── test/
    └── wire.test.ts
```

### 5.5 `packages/engine` (`@capcli/engine` — `capcli-k` Kernel)

Depends on `@capcli/protocol` and `@capcli/runtime`. Owns `capcli.db` (schema v3 Day-1 canonical — any other `user_version` rejects `E_SCHEMA_DRIFT`, no migrations, no pre-migration backups; `write_seq`/`tx_seq` + `commit_seq`, enriched `journal` + `post_state_zst` + `idx_journal_commit_seq`), `Permit` verification, dispatcher/worker execution, `io_outbox` table + `at_most_once` `WalMirror` pre-lease flush, closed JSON Schema validation, privacy core, SQLite `blobs`, lifecycle/GC, `WalMirror`, pull-only `log.snapshot`/`log.tail`, and the uniform IPC broker (`bus.wire.ts`). Holds **zero** `vault.key`, **zero** HTTP/TLS egress, **zero** webhook listener, **zero** RO SQL view pool, **zero** UX copy, **zero** build tooling, **zero** `pending_applies` policy logic, and **zero** `@dyffr` read-sync state. `topology_mode: "sharded"` fails loudly at boot; only `"standalone"` runs.

```text
packages/engine/
├── package.json
├── src/
│   ├── index.ts
│   ├── store.types.ts           # Table rows: cells, signals, io_outbox, blobs, blob_refs, applied_bundles, permits, journal, runtime_meta, pending_applies
│   ├── driver.types.ts          # MirrorHead, OutboxLease, ChangefeedEntry, ServerRegistration
│   ├── errors.core.ts           # Typed EngineError subclasses using @capcli/protocol diagnostic/exit SSOT
│   ├── json-schema.core.ts      # Zero-codegen JSON Schema evaluator over closed SchemaNode & JcsValue (`unknown` boundary param allowed)
│   ├── permit.core.ts           # Wildcard rights matcher (`emit:`, `view:`, `io:`, `approve:`), scope narrowing, taint propagation, budget math
│   ├── fence.core.ts            # `expected_epoch` & `view_fence` window containment + `@fence-cols` validator
│   ├── privacy.core.ts          # `assertNoVaultLeak`, `redactSecrets`, `synthesizePii` pure transforms
│   ├── mirror.core.ts           # S3 object key layout (`head.json`, `base_<gen>.db.zst`, `wal_<gen>/<seq>.chunk`) & canonical SigV4 strings
│   ├── store.wire.ts            # `bun:sqlite` WAL store (schema v3), `tx_seq` + `commit_seq`, 50ms BEGIN IMMEDIATE wrapper, table-owner wire modules, partial idx_cell_* reconciler, boot-time journal indexes incl. `idx_journal_commit_seq`
│   ├── permit.wire.ts           # SHA-256 `token_hash` auth, `SO_PEERCRED`/pipe check, grant/revoke/inspect (zero Vault decryption)
│   ├── worker.wire.ts           # Cold `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js` spawner, SIGKILL timeout, 5 MB egress cap
│   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, RETURNING * priority claim + aging, partition locks, 5-Effect commit + journal, crash sweep, `simulateTurn` export (hydrate state — live cell read or caller override, build `ctx{ts,uuid,scopeKey,taint,corrId,epoch,partitionKey}`, spawn cold worker, schema/transition/rights validate, return `Effect[]` without commit, journal, or budget debit)
│   ├── log.wire.ts              # Pull-only `log.snapshot` (`state` mode reads current cells; `history` reads journal) + `log.tail` (`high_water_commit_seq`, `E_CURSOR_EXPIRED`, `bundle_changed` frames, post-redaction rows)
│   ├── bus.wire.ts              # Uniform capability IPC broker (`outbox.claim/complete`, `bundle.swap`, `server.register`, `query.route` with taint check, `repair`, aggregate `health`, `vault.*`)
│   ├── supervisor.wire.ts       # Single server supervisor: peer spawn/health/projections, injected handle (no module-global registry); `data_dir` exact `private/servers/<id>`
│   ├── blobs.wire.ts            # SQLite `blobs` + `blob_refs` put/get, MIME/10MB whitelist, `strict_blob_isolation`
│   ├── lifecycle.wire.ts        # Single GC/archive owner: tombstones, ephemeral TTL, blob refcounts, DLQ/queue sweep, journal tiering, VACUUM INTO snapshots/restore
│   └── mirror.wire.ts           # Native HTTPS `WalMirror` (`If-Match` head.json CAS, 5s heartbeat, 412 fencing, cold `up` takeover pull)
└── test/
    ├── store-dispatch.test.ts
    ├── fence-permit.test.ts
    ├── blobs-log-bus.test.ts
    ├── privacy-lifecycle.test.ts
    └── mirror.test.ts
```

### 5.6 `packages/io-server` (`@capcli/io-server`) & `packages/sql-view-server` (`@capcli/sql-view-server`)

Extracted peers speaking `@capcli/wire` (`capcli __svc io` / `capcli __svc view` inside the multi-call binary):

- **`packages/io-server`:** `io.core.ts`, `io.wire.ts`, `webhook.core.ts`, `webhook.wire.ts`, `vault.wire.ts` — sole `vault.key` owner (AES-256-GCM + rotation), IP-pinned HTTP(S) egress, `429 Retry-After`, `POST /webhooks/<resource_id>`, `/metrics`, `outbox.claim`/`outbox.complete`, `assertNoVaultLeak()` pre-reply gate.
- **`packages/sql-view-server`:** `view.core.ts`, `view.wire.ts` — dedicated `{ readonly: true }` SQLite connection pool, `:scope_key` binding, `limit + 1` keyset pagination, `pi_sync` `result_sha256`, sole `Cell.prefetch[]` provider.

### 5.7 `packages/governance` (`@capcli/governance` — governance embedded in the daemon)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, and `typescript`. Owns offline `verify`, Ed25519 bundle trust/signing (`bundle-trust.wire.ts`, closed `BundleTrustPolicy`), `pending_applies` table-owner wire module (never `bumpWriteSeq`; writes without bumping `runtime_meta.write_seq`), verify concurrency gate, SQL proof with canonical emission + apply-time re-proof (9 canonical `VerifyStageName` stages: `ast_purity`, `compile`, `determinism`, `resources`, `view_proof`, `view_isolation`, `snapshot`, `scenarios`, `surface_golden`), OpenAPI 3.0/3.1 build-time sync, `apply` cutover matrix, and the 5-denial thrash circuit-breaker.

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
│   ├── contracts.core.ts        # `registry.json` ontology (incl. `.meta`) & `contracts.d.ts` emitter (`Views` vs `ExternalViews`), `@ref` reachability, >=0.85 similarity check
│   ├── openapi.core.ts          # OpenAPI 3.0/3.1 JSON validator/dereferencer (rejects Swagger 2.0, XML, `x-*`, `allOf`/`discriminator`; `<= 20` ops)
│   ├── diff.core.ts             # Bundle diff, `golden: true` lock, `change_class x env` gate matrix, Semantic Risk Card, thrash penalty math
│   ├── ts-host.wire.ts          # Loads `assets/ts-lib/` (disk or `$bunfs`), runs `tsc` program against candidate `contracts.d.ts`
│   ├── bundle.wire.ts           # Path-normalized POSIX `0700` staging, `Bun.build` pre-bundling (`<= 65536` bytes/Cell `.js`), deterministic `bundle_sha256`
│   ├── verify.wire.ts           # 9-stage runner (`ast_purity` … `surface_golden`): validates `contracts/views/*.ts` offline (zero server spawning), bans `ExternalViews` from `prefetch[]`, bans SQL extraction on `s.opaque()`, runs `sdk/examples/minimal.cell.ts`; cold `BUN_BE_BUN=1` determinism, SQL A/B tenant isolation, snapshot upcasters, async `await t.drain()` scenarios; the `compile` stage imports each pre-bundled `cells/<id>.js` (pure module) and emits its `fixtures` export into `registry.json` under `cells.<id>.fixtures[]` (`{ name, golden, schema_ver?, state, message, payload, prefetched, expect_effects }`) — fixtures become registry-resident, no separate artifact
│   ├── openapi.wire.ts          # Explicit HTTPS/file OpenAPI fetcher + SSRF guard for `init resource`
│   ├── apply.wire.ts            # `pending_applies` SQLite table-owner wire module (no `write_seq` bump), `--stage`, `--approve`/`--reject`, snapshot, out-of-lock upcasters, commits cutover via `bundle.swap` IPC (`bundle_changed` frame + provider quiesce)
│   └── thrash.wire.ts           # Tracks `(permit_id, target, error_code)` denials, deducts penalty budget, sets `permits.paused_until`
└── test/
    ├── ast-purity.test.ts
    ├── sql-proof.test.ts
    ├── verify-stages.test.ts
    ├── openapi.test.ts
    └── apply-thrash.test.ts
```

### 5.8 `packages/surface` (`@capcli/surface` — daemon surface)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/sdk`, and external `@dyffr/{codec,contracts,merkle,viewsig}` (the `@dyffr` sync edge; zero `dyffr*` filenames — `transport.wire.ts`, `transport-dispatch.wire.ts`, `emit-sync.wire.ts`, `query-sync.wire.ts`, `transport.types.ts`). Owns `TransportApp`, `surface_sync.db` (corrupt cache quarantined + rebuilt, typed outcome + log, `allowRebuild` opt-out), default operational SQL views, shipped `assets/{protocol,sdk,contracts}` materialization, RPC server bind policy (loopback/unix plaintext; non-loopback TLS `--rpc-tls-cert`/`--rpc-tls-key`/`--rpc-tls-ca` + bearer or `--rpc-allow-plaintext-nonloopback`; `Origin` rejected, `Host` validated), `SKILL.md` generation + `surface_golden` Surface conformance, and the daemon runtime/loop. The engine supervisor handle is injected through `SurfaceContext.supervisor` / `CapcliTransportDeps.supervisor` (one-shot CLI leaves it undefined and falls back to kernel-bus RPC); `status --caps` server projections ride in `CapsResult.servers` (configured servers only).

```text
packages/surface/
├── package.json                 # Runtime deps: `@capcli/{protocol,engine,governance}` + `@dyffr/{codec,contracts,merkle,viewsig}`
├── src/
│   ├── index.ts                 # Pure export barrel
│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error_at` deferred to v2 — `io_outbox.error_code` ships in v1), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error_at` deferred to v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
│   ├── args.core.ts             # universal-flag applicability table, did-you-mean, addr/mirror/rights/sync-token grammar, budget/limit ranges, fields column validation
│   ├── help.core.ts             # verb/global help generated from parser registry + applicability table (help flags == accepted flags, test-asserted)
│   ├── rights.core.ts           # grantable-rights grammar + active-registry known-rights validation
│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG` only), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback; `--within <N>(ms|s|m|h|d)` duration parser; fail-closed `assertSyncFlagsAllowedCore` + `assertInspectFlagApplicabilityCore` (`@dyffr` sync flags rejected with `E_CONTRACT_VIOLATION` outside `query`, `status --caps|--attention`, `inspect --turns`, and `View`-backed `inspect`; `--if-state` restricted to `emit`)
│   ├── default-views.core.ts    # Surface-shipped SQL + `RegistryViewEntry` definitions (`subsequences`, `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `cell_state`, `turns`) + `caps` `@dyffr` entity policy (`toCapsSyncEntitiesCore`, `toTurnSyncEntitiesCore`)
│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `summarizeCoverage(permit, cellRegistryEntry)` (message `covered` iff require_right ⊆ permit.rights (wildcard `.*`); require_clean → permit.taint === 'clean'; permit.scope_key === '*' OR === signal.scope_key; subscribes excluded) → `{ covered: string[]; missing: { msg, missing_right }[]; total }`, `projectCaps` (per-cell `can_invoke` from `summarizeCoverage`; resource line gains `ambiguous` count only — `last_error` deferred to v2), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; cells with no `status` field in state schema render `transitions: not applicable`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit = 20 }); cap 200`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)` (returns `{ static, ambiguous }` — no `last_error`), `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects, would_deny)` → `FixtureDryRunResult`, `projectDryRunOutcome(effects, would_deny)` → `{ effects, would_deny, match? }`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on `{ readonly: true }` pool for live counts, `permits` (`--for`), `io_outbox`, and `journal`; dispatches `pending_applies` as a `View` and `--turns` as `sync_entities` for `@dyffr` deltaing via `dyffr-sync.wire.ts`; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
│   ├── transport.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
│   ├── sync-cache.core.ts        # EntityPolicyConfig compilation from RegistryViewEntry.columns, ScopeMetadata, stale-baseline invalidation
│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [ambiguous N]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
│   ├── scaffold.core.ts         # `init scaffold` & `--from-corr` (with `synthesizePii`) -> Cell/Scenario/Fixture/Mock, `init resource` emitter
│   ├── skill.core.ts            # Constant-size `<= 500`-token `SKILL.md` generator & drift detector (zero entity/diagnostic table dumps)
│   ├── sync-cache.wire.ts       # `<state>/private/surface_sync.db`, `dyffr_hmac.key`, `@dyffr/{codec,viewsig,merkle}` framing, `O(1)` `read_epoch` skip, `active_bundle_sha`-only baseline invalidation, scoped View re-evaluation + divergence delta on `--if-state`
│   ├── transport.wire.ts            # Exports `TransportApp` (`baseline: true, merkle: true, wal: false, gate: false`) wired to the client transport CLI, sync flag enforcement, `status --caps`/`--turns` `@dyffr` routing, and `--wait --if-state` post-emit delta
│   ├── surface-verify.wire.ts   # `surface_golden` Surface conformance check (`SKILL.md <= 500` tokens + drift, CI-verified `sdk/examples/minimal.cell.ts`, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`, every fixture carrying `expect_effects`, `.summary()` values when declared `≤ 60` chars and non-empty, `CAPCLI_SESSION` env precedence honored)
│   └── verbs.wire.ts            # transport verb handlers (`status --caps|--attention|--drift|--slice` + optional `--session <id>`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>|permit_id|session:<id>> --session [--for <permit_id>] [--turns [--within <dur>] [--outcome <o>] [--limit N]]`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]` — `--session` falls back to `CAPCLI_SESSION`; `--dry-run --fixture` returns `FixtureDryRunResult`; `inspect <permit_id>` delegates to `permit inspect`; `inspect session:<id>` aggregates journal; incl. `query <provider>.<view>` via `query.route` + surface-owned `result_sha256`/aggregate `taint`/`degraded`, `status --caps` server lag/quarantine, `data repair <provider>`) + `up`/`down` supervisor (`embedded` | `isolated`)
└── test/
    ├── flags-cage.test.ts
    ├── sync-cache.test.ts
    ├── scaffold-skill.test.ts
    ├── transport-mcp.test.ts
    ├── archive-rpc.test.ts
    └── cli-e2e.test.ts
```

### 5.9 `packages/ext-sdk` (`@capcli/ext-sdk` — strict pure leaf)

Depends on `@capcli/protocol`, `@capcli/sdk`, and `@capcli/wire` only; zero packages import it. Owns the `viewExtension(id)` / `sinkExtension(id)` phased fluent chains, the extension runner (snapshot + `log.tail` changefeed, cursor checkpoints, poison modes, sink heartbeats through `server.register`), and the `@capcli/ext-sdk/test` harness. Extension processes are managed servers: `kind: "view"` serves registered external views over its socket, `kind: "sink"` consumes the changefeed forward-only with no listening socket. Installed extension code lives read-only under `<state>/private/extensions/<id>/` (`entry.js`, optional `addon/*.node`); writable per-server state lives under `<state>/private/servers/<id>/` (`cursor.json`, `quarantine.ndjson`, view socket). `capcli init --profile <minimal|knowledge-graph|observability>` and `capcli init --template <local-dir>` scaffold workspaces from `capcli-template.json` manifests: declared files copy into the workspace, `view_providers` merge into `system.manifest`, `private/extensions/<id>/` payloads install into state, and `servers[]` entries land in `<state>/private/instance.json` with computed `bin_sha256` and `data_dir: "private/servers/<id>"`.

### 5.10 `packages/cli` (`@capcli/cli`)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/client`, and `@capcli/surface` (zero `@dyffr`, zero `node:*`/`bun:*`). Thin set only: `bin.wire.ts`, `remote-bin.wire.ts`, `channel.wire.ts`, `argv.adapter.ts` (sole `process.argv` owner); `package.json` `bin` → `./dist/bin.wire.js` + `./dist/remote-bin.wire.js`. Bins `capcli` (local + remote) and `capcli-remote` (remote only): local lifecycle (`init`/`up`/`down`) over the shared client shell in `@capcli/client`, plus the `bun build --compile` target (`src/index.ts` → `dist/capcli`).

### 5.11 `packages/client` (`@capcli/client`)

Depends on `@capcli/protocol`, `@capcli/runtime`, and external `@dyffr/contracts` only. Remote verbs require `--rpc-addr`/`CAPCLI_ENDPOINT`/`.capcli-root` endpoint or profile; `init`/`up` rejected. Owns shell flag parsing (`--format compact|json|human`; no `--json`), RPC client (unix/http/https; ssh unsupported), MCP stdio/HTTP adapter, workspace archival (`lstat`/`O_NOFOLLOW`), and formatters. Install graph contains no engine/governance/surface/sdk/typescript/`bun:sqlite` (asserted by `verify:pack`).

---

## 6. Build, Asset Embedding & Single-Binary Execution Mechanics

```text
scripts/build-packages.wire.ts
  1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
       packages/protocol -> packages/runtime -> packages/sdk -> packages/wire -> packages/ext-sdk -> packages/engine -> packages/io-server -> packages/sql-view-server -> packages/governance -> packages/surface -> packages/client -> packages/cli
  2. Emit shipped assets:
       packages/{protocol,sdk}/src/**/*                 -> packages/surface/assets/{protocol,sdk}/
       packages/surface/assets-src/sdk/{GUIDE.md,examples/minimal.cell.ts} -> packages/surface/assets/sdk/
       packages/surface/assets-src/profiles/{minimal,knowledge-graph,observability}/ -> packages/surface/assets/profiles/
       node_modules/typescript/lib/lib.*.d.ts           -> packages/governance/assets/ts-lib/ (+ sha256 manifest.json)
  3. `bun build packages/cli/src/index.ts --compile --outfile dist/capcli`
```

1. **Dual-mode single binary (`dist/capcli`):**
   - Normal CLI/Daemon invocation executes `packages/cli/src/index.ts` -> `channel.wire.ts` (`packages/cli/src/index.ts` remains a pure export barrel to satisfy `layer-contracts.core.ts`; `channel.wire.ts` executes CLI dispatch when `import.meta.path` resolves inside `$bunfs` and `process.env.BUN_BE_BUN !== "1"`).
   - Cold Cell turn execution inside `worker.wire.ts` spawns `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, causing the embedded Bun binary to execute the pre-bundled pure `.js` Cell (which imports bundled `runner.wire.ts`) without requiring an external `bun` installation or loading host CLI/Engine code.
2. **Reproducibility & CI verification (`ci.yml`, triggers `main` + `dev`; build job runs `verify:pack`):**
   - Two consecutive `bun run build && bun run compile` passes must produce identical SHA-256 across all `packages/*/dist/**/*` + `dist/capcli`.
   - Compiled binary size must be `< 160 MiB` (`167772160` bytes), leave `git status --porcelain` empty, emit exit `1` + JSON diagnostic on stderr for invalid flags, and pass `init --seed`, `verify`, `status` with minimal `PATH="/usr/bin:/bin"`.
   - Coverage threshold `0.90` in `bunfig.toml` is enforced on aggregate functions and lines by `scripts/test.wire.ts`; the per-file table prints in full with an under-threshold file count in the summary line.

---

## 7. Runtime User Workspace & Daemon State Boundary

User projects stay free of `node_modules/` and separate agent-writable source from daemon-owned runtime state (`CAPCLI_STATE_DIR`, defaulting to `./.capcli`):

```text
user-project/
├── .capcli-root                       # instance_id UUID, optional mirror URI (`none|s3://...`), endpoint profile
├── system.manifest                    # Portable limits, capcli_version pin, blob MIME/size rules
├── tsconfig.json                      # Generated (`exactOptionalPropertyTypes: true`), resolves worktree -> public/sdk
├── SKILL.md                           # Generated <=500-token bootstrap card (verified by `surface_golden`)
├── lib/*.core.ts                      # [lazy] Pure shared helpers (`<= 300` LOC/file, `<= 1,500` total LOC)
├── cells/<id>.ts | cells/<id>/        # [lazy] Single-file or flat Cell (`index.ts`, `src/*.core.ts`, `fixtures/*.core.ts`; never nested)
├── resources/<id>.ts                  # [lazy] Typed `resource()` Io spec + OpenAPI lock + sim mocks
├── contracts/views/<id>.ts            # [lazy] Portable ExternalView descriptor (hashed in bundle_sha256; simMock; banned from prefetch[])
├── extensions/<id>.ext.ts             # [lazy] Extension source authored against @capcli/ext-sdk (viewExtension/sinkExtension)
├── views/*.sql                        # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`); default `subsequences` ships from Surface — discovery flows through `status --caps` and `inspect <cell>`, not default views
├── scenarios/<name>.ts                # [lazy] Deterministic E2E tests (`advanceClockMs`, `mockIo`, `injectWebhook`)
└── .capcli/                           # .gitignore'd; relocatable via CAPCLI_STATE_DIR
    ├── private/                       # POSIX 0700 capcli:capcli (UNREADABLE by agent UID)
    │   ├── instance.json              # Deployment-local env, profile (`embedded`\|`isolated`), servers[] (`bin_sha256`, `read_after_write`), endpoints, sim mode, workers, mirror_sync
    │   ├── capcli.db                  # Single SQLite WAL DB (schema v3; owned solely by capcli-k)
    │   ├── surface_sync.db            # Daemon Surface `@dyffr` baseline + scope cache
    │   ├── keys/                      # `isolated` binds: io child read-write `vault.key` + `private/vault/` only; `sql_view` child read-only DB/wal/shm + instance.json + bundles, no network; daemon owns root.key, bundle-signing.key, dyffr_hmac.key
    │   ├── extensions/<id>/           # Read-only installed extension code (entry.js, optional addon/*.node); bin_sha256-pinned in instance.json servers[]
    │   ├── servers/<id>/              # Writable per-server state (cursor.json, quarantine.ndjson, view socket; sinks hold no socket)
    │   ├── snapshots/                 # Pre-apply VACUUM INTO `snap_apply_<ts>_<sha>.db`
    │   └── archive/                   # Cold sealed journal `journal_<from>_<to>.sqlite.zst`
    ├── public/                        # 0755 capcli:capcli (RO to agent UID; `capcli.sock` 0666)
    │   ├── bundles/<bundle_sha256>/   # Ephemeral hydrated cache (`registry.json`, pre-bundled `cells/*.js`, `contracts.d.ts`)
    │   ├── protocol/                  # Materialized `@capcli/protocol` sources
    │   ├── sdk/                       # Materialized `@capcli/sdk` sources + GUIDE.md + examples/minimal.cell.ts + promoted `contracts.d.ts`
    │   └── capcli.sock                # Local `unix://` RPC socket
    └── worktree/                      # Agent-local slice state (`protocol/`, `sdk/` incl. GUIDE.md + minimal.cell.ts, local `contracts.d.ts`)
```
