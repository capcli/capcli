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
│   │   └── ci.yml                 # main+dev+kernel: gate -> cross-OS test (ubuntu, macos, windows) -> build + verify:pack + compile/smoke
│   └── CODEOWNERS                 # Mandatory @maintainers review on configs, packages, scripts, .github, docs
├── docs/
│   ├── capcli.architecture.md     # Canonical v1.0 runtime & primitive spec
│   ├── capcli.demo.md             # Reference E2E escrow workspace & 12-verb walkthrough
│   ├── capcli.project-structure.md # This document
│   ├── package-graph.md           # GENERATED packages/deps/file counts/DiagnosticCode table (scripts/gate/package-graph.wire.ts)
│   └── extension/capcli-ext-fs.md # Synthetic filesystem extension specification
├── packages/                      # 12 workspaces (zero Rust/native deps; DAG: protocol -> {runtime, sdk, wire} -> engine -> {io-server, sql-view-server} -> governance -> surface -> client -> cli; ext-sdk strict leaf)
│   ├── protocol/                  # @capcli/protocol (0 deps, pure; Node >=18 + Bun >=1.4.4)
│   ├── runtime/                   # @capcli/runtime (protocol only; sole node:*/bun:* owner, incl. flock lock.adapter.ts)
│   ├── sdk/                       # @capcli/sdk (protocol only; 6-interface Eden contracts + cell DSL + bind.payload/state/const; Node >=18 + Bun >=1.4.4)
│   ├── wire/                      # @capcli/wire (protocol only; IPC framing + log.snapshot/tail + outbox.authorize + atomic cursor; Node >=18 + Bun >=1.4.4)
│   ├── ext-sdk/                   # @capcli/ext-sdk (protocol+sdk+wire; strict leaf, imported by zero packages; Node >=18 + Bun >=1.4.4)
│   ├── engine/                    # @capcli/engine (protocol+runtime; capcli-k kernel only — zero IO/HTTP/vault/SQL-view pool)
│   ├── io-server/                 # @capcli/io-server (protocol+runtime+wire; sole vault.key owner, HTTP/SSRF, webhooks, /metrics)
│   ├── sql-view-server/           # @capcli/sql-view-server (protocol+runtime+wire; RO SQLite via runtime only, sole Cell.prefetch[] backend)
│   ├── governance/                # @capcli/governance (protocol+runtime+engine+io-server+sql-view-server+typescript; embedded in daemon, assets/ts-lib shipped)
│   ├── surface/                   # @capcli/surface (protocol+runtime+engine+governance+io-server+sql-view-server+wire+@dyffr/*, sdk asset-only; daemon surface)
│   ├── client/                    # @capcli/client (protocol+runtime+@dyffr/contracts; parser/RPC/MCP/formatters)
│   └── cli/                       # @capcli/cli (protocol+runtime+wire+client+surface+io-server+sql-view-server, zero @dyffr; multi-call bins)
├── extensions/
│   └── capcli-ext-fs/             # Synthetic filesystem extension (separate host process; docs/extension/capcli-ext-fs.md)
├── scripts/
│   ├── gate/                      # Static AST, type, layer, purity, test, and scaffold gate modules (incl. package-graph generator)
│   ├── build-packages.wire.ts     # Topological ESM + .d.ts build + shipped assets emitter (profile entry.js generated from *.ext.ts)
│   ├── verify-pack.wire.ts        # Packs all packages; smoke-installs tarballs outside the monorepo
│   ├── gate.wire.ts               # Gate runner (`bun run gate`; `--strict`, `--full`)
│   ├── shared.wire.ts             # Shared tsconfig.base.json parser
│   ├── test-invariants.wire.ts    # `deepFreeze`, `withTempDir`, `assertIdempotent`, `assertRoundTrip`
│   └── test-preload.wire.ts       # Sets TZ=UTC; fails exit if cwd, process.env, or tmpdir leaks
├── .gitattributes                 # Enforces LF line endings
├── .gitignore                     # Ignores node_modules/, dist/, coverage/, .capcli/, packages/*/assets/
├── .jscpd.json                    # Clone-gate ignore lock (assets-src payloads exempt; semantic clone scan in scripts/gate/clones.core.ts)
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
| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Owns the six Eden augmentation interfaces (`contracts.types.ts`, incl. `ExternalViews`); zero external npm deps; Node `>=18` + Bun `>=1.4.4`; `tsconfig.worker.json` compiles the worker entry with `types: []` |
| `packages/runtime` | `@capcli/runtime` | `@capcli/protocol` | Bun only; **sole `node:*`/`bun:*` owner** — only `src/*.adapter.ts` may import builtins, `bun:sqlite` only in `sqlite.adapter.ts` |
| `packages/wire` | `@capcli/wire` | `@capcli/protocol` | Zero external deps; Node `>=18` + Bun `>=1.4.4`; IPC client incl. `outboxAuthorize` |
| `packages/ext-sdk` | `@capcli/ext-sdk` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/wire` | Strict leaf: imported by zero of the other eleven packages (gate-enforced; profile payloads under `packages/surface/assets-src/profiles/` are the sole in-repo import surface); zero `node:*`/`bun:*`/`dyffr`/`cbor`/`blake3`; Node `>=18` + Bun `>=1.4.4`; exports `.` and `./test` |
| `packages/client` | `@capcli/client` | `@capcli/protocol`, `@capcli/runtime`, `@dyffr/contracts` | Bun only; no engine/governance/surface/sdk/typescript/`bun:sqlite` |
| `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/runtime` | Zero direct `node:*`/`bun:*`; all I/O via `@capcli/runtime` adapters; Bun only |
| `packages/io-server` | `@capcli/io-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Sole `vault.key` owner; HTTP/SSRF/webhooks via `@capcli/runtime` only; zero `capcli.db` write handle; Bun only |
| `packages/sql-view-server` | `@capcli/sql-view-server` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire` | Opens `capcli.db` `{ readonly: true }` only via `@capcli/runtime`; Bun only |
| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/io-server`, `@capcli/sql-view-server` | `typescript@5.9.3` exact-pinned + `assets/ts-lib/` (sha256 manifest); zero direct `node:*`; Bun only; consumes engine `EngineStore` + `readActiveRegistry(store)` directly |
| `packages/surface` | `@capcli/surface` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/io-server`, `@capcli/sql-view-server`, `@capcli/wire`, `@dyffr/{codec,contracts,merkle,viewsig}` (+ `@capcli/sdk` declared asset-only) | The `@dyffr` sync edge; `@capcli/sdk` is the sole asset-only declared edge (zero `src/` import; shipped SDK/profile materialization); zero direct `node:*`/`bun:sqlite`; Bun only; single `dispatch.wire.ts` verb router |
| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire`, `@capcli/client`, `@capcli/surface`, `@capcli/io-server`, `@capcli/sql-view-server` | Zero `@dyffr`, zero `node:*`/`bun:*`; multi-call `capcli` (`__svc io\|view` only; governance embedded in the daemon, no gov-server peer) + thin `capcli-remote`; Bun only |

All packages: version `1.0.0`, `publishConfig.access: public`, repository `capcli/capcli`, `files: dist + src` (+ `assets` governance/surface), `prepack` rebuilds the package via `scripts/build-packages.wire.ts` and fails exit 1 when that script is missing (never a silent no-op); `verify:pack` exercises every package prepack against a script-less staging dir (must fail) plus the wire prepack in-monorepo (must build), exports `bun`→`src` / `default`→bundled ESM `dist` / `types`→`dist` d.ts (NodeNext specifiers); `@capcli/sdk` `worker` condition → `dist/worker.wire.js`. `@dyffr/*` exact-pinned `1.0.0` external scope, isolated to `surface` (`@dyffr/{codec,contracts,merkle,viewsig}`) and `client` (`@dyffr/contracts`); augmentable app contracts live in `@capcli/sdk` and are shadowed by generated `contracts.d.ts` (`declare module "@capcli/sdk"`), distinct from `@dyffr/contracts` (transport/codec). Declared `package.json` dependencies match AST import edges 1:1, with the single explicit asset-only allowlist `surface -> @capcli/sdk`. Generated counts/graph/edges: `docs/package-graph.md` — the sole file-count and edge inventory; this document carries no hand-typed file map. No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision.

### Hard Dependency & API Bans (Enforced by `scripts/gate/`)

1. **Zero `dyffr` leakage into core layers:** `protocol`, `runtime`, `sdk`, `wire`, `ext-sdk`, `engine`, `io-server`, `sql-view-server`, `governance` fail gate on any `dyffr` identifier/string in `src/` (not just imports), plus `cbor*`/`blake3*` dependencies; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`. Only `surface` + `client` may touch `@dyffr/*`; `cli` holds zero `@dyffr`.
2. **Zero stateful `@dyffr` polyfills:** `@capcli/surface`/`@capcli/client`/`@capcli/cli` fail gate on `@dyffr/store*`, `@dyffr/wal`, or `@dyffr/gate` (Engine owns SQLite durability and `deliver_at`).
3. **Subpath & self-import ban:** `@capcli/<pkg>/<subpath>` and self-package imports are forbidden; import only package root (`@capcli/<pkg>`).
4. **Cross-package relative path ban:** Relative imports escaping `packages/<pkg>/` are forbidden.
5. **Native-first bans (`BANNED_NPM_DEPS` & `NATIVE_REPLACED_NODE_IMPORTS`):**
   - Builtin confinement (`io-owner`): `node:*`/`bun:*` (and bare builtin equivalents) may be imported **only** by `packages/runtime/src/*.adapter.ts`; `bun:sqlite` only by `runtime/src/sqlite.adapter.ts`. Native-first additionally bans `node:buffer`/`node:child_process` (and bare equivalents) even there — use `Bun.spawn`, `Uint8Array`, `Bun.zstdCompressSync` via the owning runtime adapter.
6. **Sequence, registry, and alias laws:** `bumpMutationSeq` in `packages/engine/src/store-txn.wire.ts` is the sole `write_seq`/`commit_seq` bump entry point (`"meta"` = `write_seq` only, `"state"` = both atomically); any other bump helper name fails gate. `parseRegistryJsonCore` is confined to engine registry/store internals — every other package reads the active registry through engine `readActiveRegistry(store)`. `*.wire.ts` files carry zero `export type X = ReturnType<...>` and zero pass-through `export type X = Y` aliases; `index.ts` barrels carry zero `export *` and zero renames — runtime adapters export their final names directly, with zero raw-builtin renames in any `index.ts`; exported pass-through/derived (`ReturnType`/`Awaited`/`Parameters`) type aliases and empty `interface X extends Y` aliases fail gate in core/wire/adapter/types. `@dyffr` is banned from `packages/cli/**` including its `tsconfig.json` paths. One-line local `const fail =` / `const contractError =` / `const codecFail =` wrappers around `createCapcliError` fail gate.
   - Banned npm packages: `better-sqlite3`, `sqlite3`, `uuid`, `nanoid`, `axios`, `node-fetch`, `got`, `undici`, `ws`, `express`, `fastify`, `hono`, `koa`, `commander`, `yargs`, `minimist`, `dotenv`, `fs-extra`, `glob`, `fast-glob`, `rimraf`, `mkdirp`, `chokidar`, `lodash*`, `underscore`, `moment`, `dayjs`, `date-fns`, `chalk`, `kleur`, `ora`, `@aws-sdk/client-s3`, `redis`, `ioredis`.
7. **Contra gate rules (`scripts/gate/`):** `pure-core-no-runtime` — `packages/*/src/*.core.ts` outside `packages/runtime` cannot import `@capcli/runtime`. `no-raw-sqlite-store-leak` — `store.session`, `store.txn.withDb`, and `withEngineDb` are forbidden outside `packages/engine`; the only exported raw-session gates are `withReadonlyViewDb` and `withTableOwnerDb`, with the sealed-store `WeakMap` internals inside engine `store-txn.wire.ts` and the single named table-owner binding (`"pending_applies"`) as the sole exemptions. `no-untyped-ipc-dispatch` — raw `(method: IpcMethod, params: JcsObject)` handler maps are forbidden in `engine`/`wire`/`io-server`/`sql-view-server`; dispatch goes through protocol `decodeIpcRequest`/`decodeIpcResponse` and `IpcRequestMap`/`IpcResponseMap`. `no-handrolled-http-parser` — `parseRawHttpRequest`/`chunkedBody`/`trailerEnd` and any handwritten HTTP framing are forbidden; HTTP serving is `Bun.serve` behind runtime `startPolicyHttpServer`. `no-hardcoded-node-modules-paths` — `node_modules/` paths inside `packages/*/tsconfig.json` `paths` are forbidden; workspace resolution goes through package exports.
8. **Centralized mirror write gate:** `store.txn.inImmediate` / `inImmediateTxn(store, fn)` in `packages/engine/src/store-txn.wire.ts` asserts the mirror fence before every write txn it opens — fenced store fails, unreadable instance config fences and fails `E_MIRROR_FENCED`, `mirror_sync: true` with no armed lease fences and fails `E_MIRROR_FENCED` (including `pending_applies` writes via `withTableOwnerDb`); an armed lease passes. Freshness verification (`assertMirrorFreshForWrite`) and WAL shipping (`shipMirrorForWrite`) remain async caller-side steps around the write; the gate fences, it does not verify freshness or ship. Boot txns (`inBootTxn`) assert only the fenced flag.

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
| Table-owner `*.wire.ts` (named table-owner rule) | `*.types.ts`, `*.core.ts` **ONLY** (local) | SQLite table owner. Cross-package: `{ SqliteSession }` from `@capcli/runtime` only. Zero `bun:sqlite`, zero `nowMs()` (explicit `nowMs: number`), zero presentation DTOs/registry parsing/cross-table governance. Governance table owners (e.g. `pending_applies`) never bump `runtime_meta.write_seq`; sequence bumps exist only as engine `bumpMutationSeq`. | Table owner |

### Critical `*.core.ts` Coding Constraints

1. **Same-function mutation only (`pure-immutability`):** A `*.core.ts` helper cannot mutate an array/map passed via parameter or captured from an outer function closure (e.g., nested AST visitor `walk(node)` doing `out.push(...)` fails). Use iterative `while (stack.length > 0)` loops with local `const out = []` or pure array spreads/returns.
2. **Zero async/SQL/state in `*.core.ts` (gate-enforced):** no `async` functions, no `StoreSession`/`SqliteSession`/`db.` calls, no mutable module/closure `Map`/`Set`/subscriber collections. Async callback invocation, SQL execution, and subscriber state are `*.wire.ts` by definition.
3. **Zero `JSON.parse()` `any` leakage, `unknown` allowed:** Boundary inputs enter as `unknown` anywhere and are narrowed explicitly (protocol `decode.core.ts` decoders) into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts. Reflection smuggling is banned instead: `applyWithArg`, `ownPropValue`, `createWithDescriptors`, `(x: never) =>` parameters, `JcsValue | object` / bare `object` types, and `as any` fail gate (`law-checks.core.ts`, `type-checks.core.ts`).

---

## 4. Hard Code, Type, Test & CI Ceilings

| Dimension | Hard Limit / Rule | Enforcer |
|---|---|---|
| **Comments** | Banned everywhere in code and config; gate hard-fails. Only shebangs (bin entry files) and functional directives survive. Standalone string statements banned; JSON must parse | `scripts/gate/comments.wire.ts` |
| **File suffixes** | Repo-wide whitelist, gate hard-fails outside it: package `src/` `index.ts` + `*.types/core/adapter/wire.ts`; tests `*.test.ts`; `scripts/` `*.wire.ts` (entrypoints/orchestration) / `*.core.ts` (pure) / `*.types.ts`; examples entity-id stems `cells/<id>.ts`, `cells/<id>/index.ts`, `resources/<id>.ts`, `contracts/views/<id>.ts`, `scenarios/<name>.ts` plus `lib/*.core.ts`, `server/*.wire.ts`, directory-cell `src/*.core.ts` / `fixtures/*.core.ts`, `contracts.d.ts`, `views/*.sql`, `e2e.sh`; assets-src example `*.cell.ts` | `scripts/gate/layers.core.ts` |
| **Cohesion (no LOC/param caps)** | No file/function LOC caps, no param caps, no branch-count, import-count, or export-count caps, and no formatting-shape rules (concise-arrow, else-after-return, single-use-var, one-line-first) — cohesion and duplication are judged by the semantic gates below, not by syntax counts | `quality-checks.core.ts`, `layer-contracts.core.ts` |
| **Semantic DRY gates** | `clones.core.ts` scans `*.types.ts`, same-file pairs, and 1–2 statement wrappers for duplicated bodies; `schema-ssot.core.ts` checks exported and unexported same-file types with `>= 2` properties across `Pick`/`Omit`/`&`/`extends`, property types, and `Entry\|ServerEntry\|Input\|Options\|Spec\|Config` suffixes for duplicate schema shapes; `owners.core.ts` locks single owners for `decodeStruct`, `toErrorPayload`, `resolvePartition`, `parseKeysetCursor`, `classifySchemaField`, `decodeSchemaMetaMapCore`, `findVaultLeak`, `createSemaphore`, and `makePhasedBuilder`, inspecting top-level non-exported functions as well as exports; `law-checks.core.ts` flags any function or variable declaration wrapping `createCapcliError` regardless of identifier name, applies semantic import checks for engine-forbidden edges, and requires every SQLite-using wire file to sit under the table-owner rule; `docs-check.wire.ts` fails on demo code headings with no backing file and on owner patterns matching zero live symbols | `scripts/gate/clones.core.ts`, `schema-ssot.core.ts`, `owners.core.ts`, `law-checks.core.ts`, `docs-check.wire.ts` |
| **Type strictness** | Zero `any` (explicit, implicit/semantic, `as any`); `unknown` allowed with explicit narrowing; zero `(x: never) =>`, zero bare `object` types, zero reflection helpers; zero `as` casts (except `as const`); zero `!`; zero floating Promises; one `tsconfig.base.json` extended by all 12 packages (+ `sdk/tsconfig.worker.json`, `types: []`; `extensions/capcli-ext-fs` typechecks on the same base) | `type-checks.core.ts`, `law-checks.core.ts`, `biome.json`, `tsconfig.base.json` |
| **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `packages/protocol/src/` | `quality-checks.core.ts` |
| **Console / stdout / IO globals** | IO globals (`process`, `Date`, `fetch`, `console`, timers, `Bun`, `Math.random`, …) are forbidden in all product `src/` except `packages/runtime/src/*.adapter.ts`; `process.argv` is read solely through runtime `readProcessArgv()`, and terminal/stdout access solely through runtime adapters. Clock law: only top-level `*.wire.ts` entrypoints call `nowMs()`; inner wire (incl. table owners) requires explicit `nowMs: number` | `biome.json`, `quality-checks.core.ts`, `boundaries.core.ts`, `law-checks.core.ts` |
| **Stubs & dead code** | Zero `TODO`/`FIXME`/`HACK`/`not implemented`; zero empty/trivial stub returns; zero circular imports; zero unused exports/files (`knip`); copy-paste duplication is caught by the semantic clone gate above (`clones.core.ts` over `*.types.ts`, same-file pairs, and 1–2 statement wrappers), with `assets-src/**` shipped standalone profile/example payloads as the sole clone exemption | `quality-checks.core.ts`, `scaffolds.wire.ts`, `knip`, `clones.core.ts` |
| **Tests** | Coverage threshold `0.90` in `bunfig.toml` (ratchet prevents reduction in PRs), enforced on aggregate functions and lines by `scripts/test.wire.ts` with the per-file table printed in full; zero `mock`/`spyOn`/`mock.module`; zero `.skip`/`.todo`/`.only`; zero weak matchers (`toBeDefined`, `toBeTruthy`, `toBeFalsy`, `toBeTypeOf`); zero literal/tautological `expect()`; zero `cwd`/`env`/`tmpdir` leaks | `test-checks.core.ts`, `test-preload.wire.ts`, `ci.yml` |
| **API stability** | Zero `export ... (V2\|Legacy\|Old\|Compat)` additions in `packages/*/src/**/*.ts` | `ci.yml` |

---

## 5. Production Package Responsibilities

File counts, declared dependencies, AST import edges, role counts, and the `DiagnosticCode` table are generated in `docs/package-graph.md` (`bun run scripts/gate/package-graph.wire.ts`) — never hand-typed here, and no per-file map is maintained in this document. All 12 packages extend `tsconfig.base.json` (`isolatedDeclarations: true`); `sdk` adds `tsconfig.worker.json` (`types: []`). One casing law holds across wire, registry, IPC, DB, and cursor structs: `snake_case` everywhere, including the single protocol `ViewSpec`/`ResolvedViewSpec` and ext-sdk cursor `{ after_seq, bundle_sha }`; no camelCase shadow struct exists.

### 5.1 `packages/protocol` (`@capcli/protocol`)

Zero dependencies, 100% sync-pure across all `src/` files: zero `async`, zero `node:*`/`bun:*`. Single source of truth for wire/schema/cell/resource/scenario/system/engine/governance/CLI contracts, the unified strict decoder API, diagnostic/exit SSOT, IPC method contracts (including `outbox.authorize` and post-write `state_epoch` on both `log.snapshot` and `log.tail`) with the single exhaustive typed decode table (`decodeIpcRequest`/`decodeIpcResponse` over `IpcRequestMap`/`IpcResponseMap`, `satisfies Record<IpcMethod, ...>`) and the closed `ServerHealth` union (`status: "up" | "degraded" | "rebuilding" | "down"`, required live fields, crash metadata only on `down`), and frozen constants. Two schema shapes stay distinct: `StructSpec` is the closed internal wire-decoding spec consumed by `decodeStruct` to narrow untrusted JSON into typed structs, while `SchemaNode` is the portable bundle/cell schema tree (with `SchemaMeta` `@secret`/`@pii` flags) carried in registry/bundle artifacts. Shipped in `packages/surface/assets/protocol/`. Node `>=18` + Bun `>=1.4.4`.

### 5.2 `packages/runtime` (`@capcli/runtime`)

Depends on `@capcli/protocol` only. Sole owner of `node:*`/`bun:*` (only `src/*.adapter.ts`; `bun:sqlite` only in `sqlite.adapter.ts`): filesystem, crypto, compression, SQLite, HTTP client/server, sockets, sandbox, path, module loading, process (including `readProcessArgv`), env, streams, terminal, TLS, and the OS exclusive lock (`lock.adapter.ts`: POSIX `flock(LOCK_EX | LOCK_NB)`, Windows share-none handle; kernel-released on `SIGKILL`). Shared wire helpers include anchored-assets resolution, atomic private-key writes (POSIX `0600` or stricter enforced by `assertPrivateKeyFileMode`; on Windows POSIX mode bits are synthetic — a `0666` stat never bricks boot and protection is the NTFS ACL on `<state>/private/`, which the operator owns; no ACL is set or verified by capcli and no `icacls` parsing or enforcement exists; the operator owns the NTFS ACLs on `<state>/private/` for `vault.key`, `root.key`, and the sync key alike), typed HTTP response formatting, and `Bun.serve`-backed HTTP serving (`startPolicyHttpServer`: absent `Host` fails `400` at the `Bun.serve` edge, malformed/foreign `Host` and any `Origin` fail `403`, absolute-URI targets normalize to origin-form with authority ignored while `Host`/`Origin`/bearer policy decides; no handwritten HTTP parser exists). Zero raw builtin re-exports; zero `adapter -> core`/`adapter -> adapter` imports.

### 5.3 `packages/sdk` (`@capcli/sdk`)

Depends on `@capcli/protocol` only (zero external npm dependencies). Owns the six Eden augmentation interfaces (+ `ExternalViews`, shadowed by generated `contracts.d.ts`), the immutable `cell()`/`resource()`/`scenario()` builders, static `s.*` schema DSL, declarative prefetch bindings (`bind.payload`/`bind.state`/`bind.const` — callback bindings reject), strict JCS, the derived `CellTurnCtx<TCellId, TMode, TState, TSelfMsg, TTaint = Taint>` turn-context type (directory cells alias it once instead of hand-copying `ctx` overloads), and the cold worker runtime (deterministic `ctx.uuid()` via protocol pure HMAC; worker entry under the `worker` export condition). Sources ship verbatim in `packages/surface/assets/sdk/` and materialize into user `.capcli/public/sdk/`. Node `>=18` + Bun `>=1.4.4`.

### 5.4 `packages/wire` (`@capcli/wire`)

Depends on `@capcli/protocol` only (zero external deps; Node `>=18` + Bun `>=1.4.4`). Framed JSON/JCS IPC client/server transport typed end-to-end through protocol `decodeIpcRequest`/`decodeIpcResponse` (`IpcRequestMap`/`IpcResponseMap`): `log.snapshot`/`log.tail` pull loop, `outbox.claim`/`complete`/`authorize`, `bundle.swap`, `server.register`, `query.route`, health/repair, atomic cursor encode/parse, and quarantine records. Async dispatch lives in `*.wire.ts`; `*.core.ts` stays sync-pure.

### 5.5 `packages/engine` (`@capcli/engine` — `capcli-k` Kernel)

Depends on `@capcli/protocol` and `@capcli/runtime`. Owns `capcli.db` (schema v4 Day-1 canonical — any other `user_version` rejects `E_SCHEMA_DRIFT`, no migrations; OS `capcli.lock` acquired before any read-write open and released in `store.close()`; SQLite `runtime_meta.instance_config_json` is the sole instance-config authority, with `instance.json` drift failing `E_ENV_MISMATCH`), `bumpMutationSeq` as the sole sequence law, `Permit` verification, dispatcher/worker execution, `io_outbox` table + `outbox.authorize` pre-egress gate + `at_most_once` `WalMirror` pre-lease flush, the single `commitCutoverAtomic` cutover (one `BEGIN IMMEDIATE`: `applied_bundles`, upcasts, `active_bundle_sha`, `bumpMutationSeq(db, "state")`, exactly one `bundle_changed` frame), closed JSON Schema validation, privacy transforms, SQLite `blobs`, lifecycle/GC, `WalMirror` with fenced-latch semantics, pull-only `log.snapshot`/`log.tail` emitting post-write `state_epoch` on both, `readActiveRegistry(store)` as the sole cached-registry accessor, the sealed `EngineStore` (public shape `{ dbPath, caches, txn, close }`; `SqlitePair` held in a `WeakMap` inside `store-txn.wire.ts`; exported raw-session gates are only `withReadonlyViewDb` and `withTableOwnerDb(store, "pending_applies", ...)`), the centralized mirror write gate inside `txn.inImmediate` (fences `mirror_sync` writes with no armed lease; freshness verify + WAL ship stay async caller-side), closed `EngineExecDeps` variants (`mode: "isolated" | "embedded" | "governance_snapshot"` with per-variant `vaultScan`/`sqlViewQuery`/`mirror` nullability), non-vault `@secret` leaf scrubbing of turn logs before `journal.logs_json` persists (raw-substring only: `>= 4`-char leaves replace every occurrence, shorter leaves redact whole-line exact matches; encoded forms are not claimed), and the uniform typed IPC broker + single server supervisor. Holds **zero** `vault.key`, **zero** HTTP/TLS egress, **zero** webhook listener, **zero** RO SQL view pool, **zero** UX copy, **zero** build tooling, **zero** `pending_applies` policy logic, and **zero** `@dyffr` read-sync state. `topology_mode: "sharded"` fails loudly at boot; only `"standalone"` runs.

### 5.6 `packages/io-server` (`@capcli/io-server`) & `packages/sql-view-server` (`@capcli/sql-view-server`)

Extracted peers speaking `@capcli/wire` (`capcli __svc io` / `capcli __svc view` inside the multi-call binary):

- **`packages/io-server`:** sole `vault.key` owner (AES-256-GCM + rotation, deterministic env/file collision handling), IP-pinned HTTP(S) egress with the `outbox.authorize` pre-egress permit gate immediately before fetch (revoked settles terminal `E_PERMIT_REVOKED` with zero egress; paused withholds retryably; missing gate wiring refuses real egress), `429 Retry-After`, `POST /webhooks/<resource_id>`, `/metrics`, `outbox.claim`/`outbox.complete`, `assertNoVaultLeak()` pre-reply gate (accidental-leak DLP over precomputed leak forms cached per secret value in `VaultCache.leakForms` keyed by SHA-256 fingerprint — not an adversarial wall; Caesar/XOR/gzip bypass it and containment is `sandbox` + `taint` + `Permit`), closed `ServerHealth` emission.
- **`packages/sql-view-server`:** dedicated `{ readonly: true }` SQLite access solely through `@capcli/runtime` (no direct `bun:sqlite`, no read transaction held across ticks), canonical protocol `ViewSpec`/`ResolvedViewSpec` with zero translation wrappers, `:scope_key` binding, `limit + 1` keyset pagination, `pi_sync` `result_sha256`, sole `Cell.prefetch[]` provider, closed `ServerHealth` emission.

### 5.7 `packages/governance` (`@capcli/governance` — governance embedded in the daemon)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/io-server`, `@capcli/sql-view-server`, and `typescript`. Consumes engine `EngineStore` and `readActiveRegistry(store)` directly; instance config comes from SQLite `runtime_meta.instance_config_json`, never a disk-env read. Owns offline `verify`, Ed25519 bundle trust/signing (closed `BundleTrustPolicy`; staged-signature verification covers exactly the bytes SQLite commits/hydrates — disk files never override DB artifacts), `pending_applies` table-owner wire module (writes without bumping `runtime_meta.write_seq`), verify concurrency gate, SQL proof with canonical emission + apply-time re-proof through one shared view-proof path (9 canonical `VerifyStageName` stages: `ast_purity`, `compile`, `determinism`, `resources`, `view_proof`, `view_isolation`, `snapshot`, `scenarios`, `surface_golden`), OpenAPI 3.0/3.1 build-time sync, `apply` cutover matrix, and the 5-denial thrash circuit-breaker. Cutover commits through the single engine `commitCutoverAtomic` seam, called directly through `EngineStore` in embedded mode; the `bundle.swap` IPC verb wraps that same function for out-of-process callers only.

### 5.8 `packages/surface` (`@capcli/surface` — daemon surface)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/engine`, `@capcli/governance`, `@capcli/io-server`, `@capcli/sql-view-server`, `@capcli/wire`, and external `@dyffr/{codec,contracts,merkle,viewsig}`; `@capcli/sdk` is declared solely for shipped-asset materialization (zero `src/` import). Consumes engine `EngineStore` + `readActiveRegistry(store)` directly; every verb routes through the single flat `dispatch.wire.ts` router. `loadRuntimeSnapshot(store, stateDir)` is the single runtime-snapshot loader and `renderReadonlySvcMetrics(dbPath)` the single read-only service-metrics renderer, consumed by `cli` so `cli` opens no raw SQLite. Owns `TransportApp`, `surface_sync.db` (corrupt cache quarantined + rebuilt, typed outcome + log, `allowRebuild` opt-out), default operational SQL views, shipped `assets/{protocol,sdk,profiles}` materialization, RPC server bind policy (loopback/unix plaintext; non-loopback TLS `--rpc-tls-cert`/`--rpc-tls-key`/`--rpc-tls-ca` + bearer or `--rpc-allow-plaintext-nonloopback`; `Origin` rejected, `Host` validated), `SKILL.md` generation + `surface_golden` conformance, daemon boot/loop (OS lock before socket bind/discovery; every `active_bundle_sha` change unconditionally restarts `io` + `sql_view` peers), and vault verb routing (`vault.reload` with no daemon io peer refuses typed naming `capcli up`; offline `vault.secret_set` runs under the OS DB lock). The engine supervisor handle is injected through surface context/transport deps (one-shot CLI leaves it undefined and falls back to kernel-bus RPC); `status --caps` server projections ride in `CapsResult.servers` (configured servers only).

### 5.9 `packages/ext-sdk` (`@capcli/ext-sdk` — strict pure leaf)

Depends on `@capcli/protocol`, `@capcli/sdk`, and `@capcli/wire` only; zero packages import it. Node `>=18` + Bun `>=1.4.4`. Owns the `viewExtension(id)` / `sinkExtension(id)` phased fluent chains, the extension runner (snapshot + `log.tail` changefeed consuming post-write `state_epoch` directly, cursor persisted atomically after every applied batch with no lazy flush window, `clean_only` views forcing snapshot rebuild on boot, `onBundleChange` defaulting to `"rebuild"` with `"noop"` honored only on unchanged `schema_hash`, poison modes, sink heartbeats through `server.register`), and the `@capcli/ext-sdk/test` harness. Extension processes are managed servers: `kind: "view"` serves registered external views over its socket, `kind: "sink"` consumes the changefeed forward-only with no listening socket. Installed extension code lives read-only under `<state>/private/extensions/<id>/` (`entry.js`, optional `addon/*.node`); writable per-server state lives under `<state>/private/servers/<id>/` (`cursor.json`, `quarantine.ndjson`, view socket). `capcli init --profile <minimal|knowledge-graph|observability>` and `capcli init --template <local-dir>` scaffold workspaces from `capcli-template.json` manifests: declared files copy into the workspace, `view_providers` merge into `system.manifest`, `private/extensions/<id>/` payloads install into state, and `servers[]` entries land in `<state>/private/instance.json` with computed `bin_sha256` and `data_dir: "private/servers/<id>"`. Every shipped profile `system.manifest` carries `capcli_version: "1.0.0"`.

### 5.10 `packages/cli` (`@capcli/cli`)

Depends on `@capcli/protocol`, `@capcli/runtime`, `@capcli/wire`, `@capcli/client`, `@capcli/surface`, `@capcli/io-server`, and `@capcli/sql-view-server` (zero `@dyffr` anywhere including `tsconfig.json` paths, zero `node:*`/`bun:*`; argv comes from runtime `readProcessArgv()`, and `__svc io|view` start functions import directly from `@capcli/io-server`/`@capcli/sql-view-server` so declared deps match AST edges). Bins `capcli` (local + remote) and `capcli-remote` (remote only): local lifecycle (`init`/`up`/`down`) over the shared client shell in `@capcli/client`, plus the `bun build --compile` target. When `<stateDir>/private/capcli.lock` is held by a live daemon, transient socket probe errors fail typed naming the endpoint — never an offline fallback.

### 5.11 `packages/client` (`@capcli/client`)

Depends on `@capcli/protocol`, `@capcli/runtime`, and external `@dyffr/contracts` only (imported directly; zero forked transport types). Remote verbs require `--rpc-addr`/`CAPCLI_ENDPOINT`/`.capcli-root` endpoint or profile; `init`/`up` rejected. Owns shell flag parsing over protocol `ParsedCommand` (`--format compact|json|human`; no `--json`), RPC client (unix/http/https; ssh unsupported), MCP stdio/HTTP adapter, workspace archival (`lstat`/`O_NOFOLLOW`), formatters, and one unified RPC error mapper. Install graph contains no engine/governance/surface/sdk/typescript/`bun:sqlite` (asserted by `verify:pack`).

## 6. Build, Asset Embedding & Single-Binary Execution Mechanics

```text
scripts/build-packages.wire.ts
  0. Package build order derives topologically from `packages/*/package.json` and the profile list from `assets-src/profiles/` directory entries; asset manifest hashes emit into `assets/` JSON and `build` never mutates tracked `packages/*/src/*-anchor.core.ts` files.
  1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
       packages/protocol -> packages/runtime -> packages/sdk -> packages/wire -> packages/ext-sdk -> packages/engine -> packages/io-server -> packages/sql-view-server -> packages/governance -> packages/surface -> packages/client -> packages/cli
  2. Emit shipped assets:
       packages/{protocol,sdk}/src/**/*                 -> packages/surface/assets/{protocol,sdk}/
       packages/surface/assets-src/sdk/{GUIDE.md,examples/minimal.cell.ts} -> packages/surface/assets/sdk/
       packages/surface/assets-src/profiles/{minimal,knowledge-graph,observability}/ -> packages/surface/assets/profiles/ (profile extension entry.js generated by bundling extensions/*.ext.ts; zero hand-maintained entry.js copies)
       node_modules/typescript/lib/lib.*.d.ts           -> packages/governance/assets/ts-lib/ (+ sha256 manifest.json)
  3. `bun build packages/cli/src/index.ts --compile --outfile dist/capcli`
```

1. **Dual-mode single binary (`dist/capcli`):**
   - Normal CLI/Daemon invocation executes `packages/cli/src/index.ts` -> `channel.wire.ts` (`packages/cli/src/index.ts` remains a pure export barrel to satisfy `layer-contracts.core.ts`; `channel.wire.ts` executes CLI dispatch when `import.meta.path` resolves inside `$bunfs` and `process.env.BUN_BE_BUN !== "1"`).
   - Cold Cell turn execution inside `worker.wire.ts` spawns `BUN_BE_BUN=1 <self_exe> run <bundle>/cells/<id>.js`, causing the embedded Bun binary to execute the pre-bundled pure `.js` Cell (which imports the bundled SDK worker runtime) without requiring an external `bun` installation or loading host CLI/Engine code.
2. **Reproducibility & CI verification (`ci.yml`, triggers `main` + `dev` + `kernel`; test and build matrices run ubuntu + macos + windows; build job runs `verify:pack`):**
   - Two consecutive `bun run build && bun run compile` passes must produce identical SHA-256 across all `packages/*/dist/**/*` + `dist/capcli`.
   - Compiled binary size must be `< 160 MiB` (`167772160` bytes), leave `git status --porcelain` empty, emit exit `1` + JSON diagnostic on stderr for invalid flags, and pass `init --seed`, `verify`, `status` with minimal `PATH="/usr/bin:/bin"`.
   - Coverage threshold `0.90` in `bunfig.toml` is enforced on aggregate functions and lines by `scripts/test.wire.ts` on every run including filtered/extra-arg runs (coverage-disabling flags reject); the per-file table prints in full with an under-threshold file count in the summary line. `bunfig.toml` `coveragePathIgnorePatterns` excludes `scripts/**` and `packages/*/assets/**` from the aggregate — gate/build script coverage is not counted and is proven by gate plant checks plus `verify:pack`, not by the coverage number.

---

## 7. Runtime User Workspace & Daemon State Boundary

User projects stay free of `node_modules/` and separate agent-writable source from daemon-owned runtime state (`CAPCLI_STATE_DIR`, defaulting to `./.capcli`):

```text
user-project/
├── .capcli-root                       # instance_id UUID, optional mirror URI (`none|s3://...`), endpoint profile
├── system.manifest                    # Portable limits, capcli_version pin, blob MIME/size rules
├── tsconfig.json                      # Generated (`exactOptionalPropertyTypes: true`), resolves worktree -> public/sdk; `exclude: ["modules/**"]`
├── SKILL.md                           # Generated <=500-token bootstrap card (verified by `surface_golden`)
├── lib/*.core.ts                      # [lazy] Pure shared helpers (`<= 300` LOC/file, `<= 1,500` total LOC)
├── cells/<id>.ts | cells/<id>/        # [lazy] Single-file or flat Cell (`index.ts`, `src/*.core.ts`, `fixtures/*.core.ts`; never nested)
├── resources/<id>.ts                  # [lazy] Typed `resource()` Io spec + OpenAPI lock + sim mocks
├── contracts/views/<id>.ts            # [lazy] Portable ExternalView descriptor (hashed in bundle_sha256; sim_mock; banned from prefetch[])
├── extensions/<id>.ext.ts             # [lazy] Extension source authored against @capcli/ext-sdk (viewExtension/sinkExtension)
├── views/*.sql                        # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`); default `subsequences` ships from Surface — discovery flows through `status --caps` and `inspect <cell>`, not default views
├── scenarios/<name>.ts                # [lazy] Deterministic E2E tests (`advanceClockMs`, `mockIo`, `injectWebhook`)
├── modules/<id>/                      # [lazy] Vendored composable module, flat depth-1, declared in system.manifest modules[] (source = "modules/<id>")
│   ├── cells/ views/ resources/       # Module entities authored explicitly as <id>__<local> (zero AST linker)
│   ├── contracts/views/ scenarios/    # Module ExternalView descriptors + scenarios (own private cells callable in verify)
│   ├── lib/*.core.ts                  # Per-module lib budget: <= 300 LOC/file, <= 1,500 LOC/module, independent of root lib/
│   ├── extensions/                    # Excluded from module sha256 and bundle_sha256
│   └── tsconfig.json                  # Module-local program; root tsconfig.json excludes modules/**
└── .capcli/                           # .gitignore'd; relocatable via CAPCLI_STATE_DIR
    ├── private/                       # POSIX 0700 capcli:capcli (UNREADABLE by agent UID)
    │   ├── instance.json              # Deployment-local env, profile (`embedded`\|`isolated`), servers[] (`bin_sha256`, `read_after_write`), endpoints, sim mode, workers, mirror_sync
    │   ├── capcli.db                  # Single SQLite WAL DB (schema v4; owned solely by capcli-k)
│   │   ├── capcli.lock                # OS exclusive lock (flock / share-none handle) held by the live store owner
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

Composable modules (`modules/<id>/`, `docs/capcli.architecture.md` §1.6) vendor flat into the workspace and compose into the single bundle; there are no module-to-module dependencies. The generated `contracts.d.ts` is two-tier: root/public (root entities + module `public` exports only, from `system.manifest` `modules[].exports`, the sole visibility SSOT) and module-local (that module's full public + private surface, used for module typechecking and `--slice <module>` worktrees, zero sibling-module leaks). Root and module `tsconfig.json` programs stay isolated — root carries `exclude: ["modules/**"]` — so `declare module "@capcli/sdk"` never merges private module types into root.
