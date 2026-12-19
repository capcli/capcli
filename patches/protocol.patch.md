### Package Identity & Boundary Decision

Name the centralized package **`packages/protocol` (`@capcli/protocol`)**, not `@capcli/contracts` or `@capcli/core`:
- `@capcli/contracts` collides with the user-workspace Eden ambient module (`contracts.d.ts` / `declare module '@capcli/contracts'`).
- `@capcli/core` collides with the `*.core.ts` FCIS layer convention and `CORE_CAPCLI_KEYS`.
- `@capcli/protocol` sits at root depth `0` of the workspace DAG with **zero external/node/bun dependencies**, **100% pure `src/`** (including `*.wire.ts`), and **SSOT ownership** of diagnostic/exit/flag/limit constants and shared primitive contracts.
- Because `packages/sdk` embeds into user projects that lack `node_modules/`, `build-packages.ts` also emits `packages/cli/assets/protocol/` alongside `packages/cli/assets/sdk/`.

---

### Diff Patches

```diff
--- a/.github/CODEOWNERS
+++ b/.github/CODEOWNERS
@@ -4,7 +4,9 @@
 /biome.json @maintainers
 /bunfig.toml @maintainers
 /knip.json @maintainers
 /.jscpd.json @maintainers
+/packages/protocol/ @maintainers
 /packages/sdk/ @maintainers
 /packages/engine/ @maintainers
 /packages/governance/ @maintainers
+/packages/cli/ @maintainers
 /scripts/ @maintainers
```

```diff
--- a/scripts/build-packages.ts
+++ b/scripts/build-packages.ts
@@ -3,7 +3,7 @@
 import ts from "typescript";
 import { loadBaseTsConfig } from "./shared";
 
-const BUILD_ORDER: readonly string[] = ["sdk", "engine", "governance", "cli"];
+const BUILD_ORDER: readonly string[] = ["protocol", "sdk", "engine", "governance", "cli"];
 
 const TS_LIB_FILE_RE: RegExp = /^lib\.(?:es|decorators).*\.d\.ts$/;
 
@@ -20,12 +20,14 @@
 
 function emitEmbeddedAssets(rootDir: string): void {
   const packagesRoot = resolve(rootDir, "packages");
-  const sdkSrc = join(packagesRoot, "sdk", "src");
-  const sdkAssets = join(packagesRoot, "cli", "assets", "sdk");
-  if (existsSync(sdkSrc)) {
-    rmSync(sdkAssets, { recursive: true, force: true });
-    copyDir(sdkSrc, sdkAssets);
+  for (const pkg of ["protocol", "sdk"]) {
+    const srcDir = join(packagesRoot, pkg, "src");
+    const assetsDir = join(packagesRoot, "cli", "assets", pkg);
+    if (existsSync(srcDir)) {
+      rmSync(assetsDir, { recursive: true, force: true });
+      copyDir(srcDir, assetsDir);
+    }
   }
   const tsLibDir = join(rootDir, "node_modules", "typescript", "lib");
   const tsLibAssets = join(packagesRoot, "governance", "assets", "ts-lib");
```

```diff
--- a/scripts/gate/types.ts
+++ b/scripts/gate/types.ts
@@ -12,7 +12,8 @@
   isPure: boolean;
 }
 
-export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["sdk"]);
+export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["protocol", "sdk"]);
+export const ZERO_EXT_DEP_PKGS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/sdk"]);
 
 export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
 
@@ -112,9 +113,10 @@
 export const SKIP_TEST_PROPS: ReadonlySet<string> = new Set(["skip", "todo", "only"]);
 
 export const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
-  "@capcli/sdk": [],
-  "@capcli/engine": ["@capcli/sdk"],
-  "@capcli/governance": ["@capcli/sdk", "@capcli/engine"],
+  "@capcli/protocol": [],
+  "@capcli/sdk": ["@capcli/protocol"],
+  "@capcli/engine": ["@capcli/protocol", "@capcli/sdk"],
+  "@capcli/governance": ["@capcli/protocol", "@capcli/sdk", "@capcli/engine"],
   "@capcli/cli": [
+    "@capcli/protocol",
     "@capcli/sdk",
     "@capcli/engine",
     "@capcli/governance",
@@ -126,7 +128,7 @@
   ],
 };
 
-const CORE_CAPCLI_KEYS: ReadonlySet<string> = new Set(["@capcli/sdk", "@capcli/engine", "@capcli/governance"]);
+const CORE_CAPCLI_KEYS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/sdk", "@capcli/engine", "@capcli/governance"]);
 
 const FORBIDDEN_CORE_DEP_RE: RegExp = /^(?:@dyffr\/|cbor|blake3)/;
 const FORBIDDEN_CLI_DEP_RE: RegExp = /^@dyffr\/(?:store[^/]*|wal|gate)$/;
@@ -144,6 +146,7 @@
 export function isPureCoreTarget(pkg: PackageContext | null, relPath: string): boolean {
   if (!isProductSrc(relPath)) return false;
   if (relPath.endsWith(".core.ts")) return true;
+  if (pkg !== null && pkg.key === "@capcli/protocol") return true;
   return pkg !== null && pkg.isPure === true && !relPath.endsWith(".wire.ts");
 }
```

```diff
--- a/scripts/gate/boundaries.ts
+++ b/scripts/gate/boundaries.ts
@@ -100,14 +100,20 @@
   if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
 }
 
+function checkPkgExternalRule(ctx: BoundaryCtx, pkgKey: string, specNode: ts.Node, specifier: string): boolean {
+  const reason = isForbiddenPkgDep(pkgKey, specifier);
+  if (reason !== null) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
+    return true;
+  }
+  if (ctx.inSrc && pkgKey === "@capcli/protocol") {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `@capcli/protocol must not import '${specifier}'`, ctx.issues);
+    return true;
+  }
+  return false;
+}
+
 function validatePackageImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
-  if (ctx.pkg !== null) {
-    const reason = isForbiddenPkgDep(ctx.pkg.key, specifier);
-    if (reason !== null) {
-      addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
-      return;
-    }
-  }
+  if (ctx.pkg !== null && checkPkgExternalRule(ctx, ctx.pkg.key, specNode, specifier)) return;
   if (isPureCoreTarget(ctx.pkg, ctx.relPath)) {
     const isNodeOrBun = specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:");
```

```diff
--- a/scripts/gate/scaffolds.ts
+++ b/scripts/gate/scaffolds.ts
@@ -2,7 +2,7 @@
 import { relative } from "node:path";
 import ts from "typescript";
 import { resolvePackageContext } from "./boundaries";
-import { ALLOWED_WORKSPACE_DEPS, BANNED_NPM_DEPS, type GateIssue, isForbiddenPkgDep } from "./types";
+import { ALLOWED_WORKSPACE_DEPS, BANNED_NPM_DEPS, type GateIssue, ZERO_EXT_DEP_PKGS, isForbiddenPkgDep } from "./types";
 
 export function parseJsonObject(filePath: string): ts.ObjectLiteralExpression | null {
   const sf = ts.parseJsonText(filePath, readFileSync(filePath, "utf8"));
@@ -34,6 +34,10 @@
       issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
       continue;
     }
+    if (ZERO_EXT_DEP_PKGS.has(pkgKey) && !isWorkspaceSpecifier(dep)) {
+      issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must declare zero external dependencies` });
+      continue;
+    }
     if (isForbiddenPkgDep(pkgKey, dep) !== null) {
       issues.push({ file: rel, line: 1, col: 1, rule: "forbidden-pkg-dep", message: `${pkgKey} must not depend on ${dep}` });
       continue;
```

```diff
--- a/scripts/gate/quality-checks.ts
+++ b/scripts/gate/quality-checks.ts
@@ -4,7 +4,7 @@
 const STUB_PATTERN = /\b(?:TODO|FIXME|XXX|HACK)\b|not implemented/i;
-const SSOT_DIRS: readonly string[] = ["packages/engine/src/", "packages/sdk/src/"];
+const SSOT_DIRS: readonly string[] = ["packages/protocol/src/"];
 const SSOT_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set(["E_PERMIT_INVALID", "E_SECRET_LEAK", "E_VERIFY_AST"]);
 
@@ -174,7 +174,7 @@
   if (isLiteral) code = node.text;
   else if ((ts.isPropertyAssignment(node) || ts.isEnumMember(node)) && ts.isIdentifier(node.name)) code = node.name.text;
   if (SSOT_DIRS.some((dir) => relPath.startsWith(dir)) || code === null || !SSOT_DIAGNOSTIC_CODES.has(code)) return;
-  addNodeIssue(sf, relPath, node, "ssot-magic", `diagnostic code '${code}' belongs solely in @capcli/sdk or @capcli/engine src`, issues);
+  addNodeIssue(sf, relPath, node, "ssot-magic", `diagnostic code '${code}' belongs solely in @capcli/protocol src`, issues);
 }
```

```diff
--- a/docs/capcli.architecture.md
+++ b/docs/capcli.architecture.md
@@ -33,7 +33,7 @@
     ↓ gates
 Engine     (cells, signals, io_outbox, blobs, bundles, permits, views, journal, WalMirror, subprocess runner, capcli.db)
 ```
 
-No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as four decoupled Bun workspace packages (`packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/sdk` sources and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/sdk/` on `init`); `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
+No layer may import internals of a layer above it. `Engine` holds zero UX cursors, zero prompt copy, zero build-tooling state, zero read-sync framing/cache state, and zero operational query heuristics. `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`). The `capcli` implementation ships as five decoupled Bun workspace packages (`packages/protocol`, `packages/sdk`, `packages/engine`, `packages/governance`, `packages/cli`), compiled into a single `capcli` binary via `bun build --compile` (with `@capcli/protocol`, `@capcli/sdk` sources, and `lib.*.d.ts` embedded in `$bunfs` and materialized into `.capcli/public/{protocol,sdk}/` on `init`); `packages/protocol` holds zero dependencies (pure contracts, interfaces, types, and SSOT constants shared across all packages), and `packages/sdk` holds zero Engine, FS, network, or `bun:sqlite` imports. `packages/cli` (`Surface`) consumes the external **`@dyffr/*` state-sync SDK** in zero-polyfill stateful mode (`@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp`; zero `@dyffr/{store,wal,gate}` polyfills since `Engine` owns durability, `dedup_keys`, and `deliver_at`) by implementing `TransportApp` to drive both CLI (`serveCli`) and MCP (`serveMcp`); `packages/protocol`, `packages/sdk`, `packages/engine`, and `packages/governance` hold zero `dyffr`, `CBOR`, or `BLAKE3` dependencies.
 
 ### Threat Model (Two Isolation Zones)
@@ -307,19 +307,20 @@
 ```text
 capcli/
 └── packages/
+    ├── protocol/                    # 0 deps: shared contracts, interfaces, primitive/surface types, SSOT constants (exit/diagnostic codes, frozen limits, flags)
     ├── sdk/                         # 0 deps: fluent cell() chain, static s.* (incl. s.ioReply), strict JCS, pure-TS sync SHA-256 HMAC, ctx.awaitIo()/awaitSend(), views.<k>.fence(), stdin→stdout harness
     ├── engine/                      # bun:sqlite store, zero-codegen JSON Schema validator, dispatcher, Io driver, cold Bun runner, scrubbers
     ├── governance/                  # typescript compiler API (typecheck+AST), OpenAPI parser, SQL whitelist, determinism, Bun.build, apply matrix, snapshots
     └── cli/                         # External @dyffr/{codec,viewsig,merkle,cli,mcp} TransportApp host (serveCli + serveMcp), control-plane Bun.stringWidth() formatters, RpcTransport (unix/ssh/https), SKILL.md (→ single binary)
 ```
 
 ### User Project Workspace (`workspace/` — Lazy Materialization, Zero `node_modules`)
 
-`init` writes `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), `system.manifest` (portable `System` constraints), `<state>/private/instance.json` (synced into `runtime_meta.instance_config_json`), `tsconfig.json` (resolving `@capcli/sdk` and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `<state>/public/sdk/`), `SKILL.md`, and `<state>/` (`CAPCLI_STATE_DIR`, `.gitignore`d); domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
-When `CAPCLI_STATE_DIR` relocates `<state>` outside the repo, `up` and `init` keep lightweight `sdk/` + `contracts.d.ts` files synced in `./.capcli/worktree/` so IDE typechecking works with zero manual setup.
+`init` writes `.capcli-root` (`instance_id`, optional `mirror` URI, and endpoint), `system.manifest` (portable `System` constraints), `<state>/private/instance.json` (synced into `runtime_meta.instance_config_json`), `tsconfig.json` (resolving `@capcli/protocol`, `@capcli/sdk`, and `@capcli/contracts` from `.capcli/worktree/` first, falling back to `<state>/public/`), `SKILL.md`, and `<state>/` (`CAPCLI_STATE_DIR`, `.gitignore`d); domain directories (`lib/`, `cells/`, `resources/`, `views/`, `scenarios/`) materialize lazily via `init scaffold`, `init resource`, or `init --seed`.
+When `CAPCLI_STATE_DIR` relocates `<state>` outside the repo, `up` and `init` keep lightweight `protocol/` + `sdk/` + `contracts.d.ts` files synced in `./.capcli/worktree/` so IDE typechecking works with zero manual setup.
 
 ```text
 workspace/
@@ -340,7 +341,7 @@
 └── .capcli/                         # DAEMON-OWNED (relocatable via CAPCLI_STATE_DIR)
     ├── private/                     # 0700 capcli:capcli (NEVER readable by agent): instance.json, capcli.db, keys/, snapshots/
-    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), sdk/ (+ contracts.d.ts), capcli.sock
+    └── public/                      # 0755 capcli:capcli (RO to agent): bundles/<bundle_sha256>/ (hydrated cache), protocol/, sdk/ (+ contracts.d.ts), capcli.sock
 ```
 
 **--slice <cell_id> Working Slice (Surface/Tooling):** ...
@@ -445,7 +446,7 @@
 ## 7. Delivery Boundary
 
 ### Day-1 (`v1` Cohesive Core)
-- Single-writer `bun:sqlite` Engine (`<state>/private/capcli.db` `0700` via `CAPCLI_STATE_DIR`, WAL + checkpoint guard, native `WalMirror` `none | s3://...` with `If-Match` fencing + generation WAL, DB-backed `bundles`, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 4 decoupled Bun packages compiled to one binary.
+- Single-writer `bun:sqlite` Engine (`<state>/private/capcli.db` `0700` via `CAPCLI_STATE_DIR`, WAL + checkpoint guard, native `WalMirror` `none | s3://...` with `If-Match` fencing + generation WAL, DB-backed `bundles`, atomic `RETURNING *` claim, 50 ms txn ceiling, partition locks, priority + aging, `dedup_keys`, SQLite `blobs` + refcount GC, `journal` in-txn, `VACUUM INTO` pre-apply snapshots + `--recovery`) built across 5 decoupled Bun packages compiled to one binary.
```

```diff
--- a/docs/capcli.demo.md
+++ b/docs/capcli.demo.md
@@ -22,7 +22,7 @@
 └── .capcli/                          # Daemon-owned, .gitignore'd (relocatable via CAPCLI_STATE_DIR)
     ├── private/                      # 0700 capcli:capcli (instance.json, capcli.db, keys/, snapshots/)
-    └── public/                       # 0755 capcli:capcli (bundles/<sha>/ hydrated cache, sdk/contracts.d.ts, capcli.sock)
+    └── public/                       # 0755 capcli:capcli (bundles/<sha>/ hydrated cache, protocol/, sdk/contracts.d.ts, capcli.sock)
 ```
 
 ---
@@ -111,6 +111,10 @@
     "noEmit": true,
     "skipLibCheck": true,
     "paths": {
+      "@capcli/protocol": [
+        "./.capcli/worktree/protocol/index.ts",
+        "./.capcli/public/protocol/index.ts"
+      ],
       "@capcli/sdk": [
         "./.capcli/worktree/sdk/index.ts",
         "./.capcli/public/sdk/index.ts"
```

```diff
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -18,7 +18,8 @@
 │   ├── capcli.architecture.md     # Canonical v1.0 runtime & primitive spec
 │   ├── capcli.demo.md             # Reference E2E escrow workspace & 10-verb walkthrough
 │   └── project-structure.md       # This document
-├── packages/                      # Bun workspaces (build order: sdk -> engine -> governance -> cli)
+├── packages/                      # Bun workspaces (build order: protocol -> sdk -> engine -> governance -> cli)
+│   ├── protocol/                  # @capcli/protocol
 │   ├── sdk/                       # @capcli/sdk
 │   ├── engine/                    # @capcli/engine
 │   ├── governance/                # @capcli/governance
@@ -56,16 +57,17 @@
 
 | Package | Workspace Name | Allowed `@capcli/*` & `@dyffr/*` Dependencies | External Runtime Allowances |
 |---|---|---|---|
-| `packages/sdk` | `@capcli/sdk` | `[]` (Zero dependencies) | None |
-| `packages/engine` | `@capcli/engine` | `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
-| `packages/governance` | `@capcli/governance` | `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
-| `packages/cli` | `@capcli/cli` | `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/sdk/`, `node:fs`, `node:path`, Bun/Web native APIs |
+| `packages/protocol` | `@capcli/protocol` | `[]` (Zero dependencies) | None (100% pure across all `src/` files) |
+| `packages/sdk` | `@capcli/sdk` | `@capcli/protocol` | Zero external npm dependencies |
+| `packages/engine` | `@capcli/engine` | `@capcli/protocol`, `@capcli/sdk` | `bun:sqlite`, Bun/Web native APIs, `node:fs`, `node:path` |
+| `packages/governance` | `@capcli/governance` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine` | `typescript` (compiler API) + `assets/ts-lib/` |
+| `packages/cli` | `@capcli/cli` | `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, `@dyffr/codec`, `@dyffr/viewsig`, `@dyffr/merkle`, `@dyffr/cli`, `@dyffr/mcp` | `assets/{protocol,sdk}/`, `node:fs`, `node:path`, Bun/Web native APIs |
 
 ### Hard Dependency & API Bans (Enforced by `scripts/gate/`)
 
-1. **Zero `@dyffr` / `cbor` / `blake3` leakage into core layers:** `@capcli/sdk`, `@capcli/engine`, `@capcli/governance` fail gate on any `@dyffr/*`, `cbor*`, or `blake3*` import/dependency.
+1. **Zero `@dyffr` / `cbor` / `blake3` leakage into core layers:** `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance` fail gate on any `@dyffr/*`, `cbor*`, or `blake3*` import/dependency; `@capcli/protocol` additionally forbids all external/node/bun imports in `src/`.
 2. **Zero stateful `@dyffr` polyfills in CLI:** `@capcli/cli` fails gate on `@dyffr/store*`, `@dyffr/wal`, or `@dyffr/gate` (Engine owns SQLite durability, `dedup_keys`, and `deliver_at`).
 3. **Subpath & self-import ban:** `@capcli/<pkg>/<subpath>` and self-package imports are forbidden; import only package root (`@capcli/<pkg>`).
 4. **Cross-package relative path ban:** Relative imports escaping `packages/<pkg>/` are forbidden.
@@ -96,7 +98,7 @@
 
 ### Why Tests Live in `packages/<pkg>/test/*.test.ts` (Never `src/*.test.ts`)
 
-1. `scripts/build-packages.ts` recursively copies `packages/sdk/src/` into `packages/cli/assets/sdk/` — placing tests in `src/` would embed test files into `.capcli/public/sdk/`.
+1. `scripts/build-packages.ts` recursively copies `packages/{protocol,sdk}/src/` into `packages/cli/assets/{protocol,sdk}/` — placing tests in `src/` would embed test files into `.capcli/public/{protocol,sdk}/`.
 2. `scripts/build-packages.ts` recursively runs `tsc --emitDeclarationOnly` over all `.ts` files under `packages/*/src/` — placing tests in `src/` would pollute `packages/*/dist/` with test `.d.ts` files.
 3. `tsconfig.base.json`, `knip.json`, and `scripts/gate.ts` (`isTestPath`) fully include `packages/<pkg>/test/*.test.ts`.
 
@@ -106,7 +108,7 @@
 |---|---|---|---|
 | `src/index.ts` (`index`) | `*.types.ts`, `*.wire.ts` | **ONLY** `ExportDeclaration` (`export { a } from './x.wire'`, `export type { T } from './x.types'`). Zero `export *`, zero aliases (`as`), zero direct `*.core.ts` exports. | Pure barrel only |
-| `*.types.ts` (`types`) | `*.types.ts` | Zero `export ... from`, zero aliases, zero pass-through `type A = B` / `interface A extends B {}`. | Pure in `@capcli/sdk`; types-only everywhere |
+| `*.types.ts` (`types`) | `*.types.ts` | Zero `export ... from`, zero aliases, zero pass-through `type A = B` / `interface A extends B {}`. | Pure in `@capcli/protocol` & `@capcli/sdk`; types-only everywhere |
 | `*.core.ts` (`core`) | `*.types.ts` **ONLY** | **Cannot import other `*.core.ts` or `*.wire.ts`** (Hub-and-Spoke star topology). Must be reachable from `src/index.ts` via `valueEdges` (via `*.wire.ts`). | Full purity (`pure-core-zero-io`, `pure-immutability`, `pure-no-module-state`) |
 | `*.wire.ts` (`wire`) | `*.types.ts`, `*.core.ts`, `*.wire.ts` | **ONLY** files allowed to import `packages/*/assets/**`. Must wrap/compose `*.core.ts` into exported symbols (cannot re-export imported identifiers directly or alias via `const x = imp`). Must be reachable from `src/index.ts`. | Imperative/I/O shell; `console`/`process.stdout` restricted to 3 allowlisted files |
@@ -129,7 +131,7 @@
 | **Control flow hygiene** | Concise arrows (`x => expr`, no `{ return expr; }`); no nested ternaries; no redundant `else` after `return`/`throw`; no single-use var immediately returned | `quality-checks.ts` |
 | **Type strictness** | Zero `any`; zero `unknown` outside boundary-validator params; zero `as` casts (except `as const`); zero `!` non-null assertions; zero floating Promises; `isolatedDeclarations` + `exactOptionalPropertyTypes` | `type-checks.ts`, `biome.json`, `tsconfig.base.json` |
-| **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `sdk`/`engine` `src/` | `quality-checks.ts` |
+| **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `packages/protocol/src/` | `quality-checks.ts` |
 | **Console / stdout** | `console` and `process.stdout`/`Bun.stdout` **allowed only** in `packages/cli/src/channel.wire.ts`, `packages/cli/src/mcp.wire.ts`, `packages/sdk/src/runner.wire.ts` (plus `scripts/`) | `biome.json`, `quality-checks.ts` |
 | **Stubs & dead code** | Zero `TODO`/`FIXME`/`HACK`/`not implemented`; zero empty/trivial stub returns; zero circular imports; zero unused exports/files (`knip`); zero copy-paste `≥ 50` tokens / `≥ 5` lines (`jscpd`) | `quality-checks.ts`, `scaffolds.ts`, `knip`, `jscpd` |
 | **Tests** | `≥ 90%` coverage (`bunfig.toml` threshold ratchet prevents reduction in PRs); zero `mock`/`spyOn`/`mock.module`; zero `.skip`/`.todo`/`.only`; zero weak matchers (`toBeDefined`, `toBeTruthy`, `toBeFalsy`, `toBeTypeOf`); zero literal/tautological `expect()`; zero `cwd`/`env`/`tmpdir` leaks | `test-checks.ts`, `test-preload.ts`, `ci.yml` |
@@ -139,18 +141,31 @@
 
 ## 5. Production Package Layout (File-by-File Map)
 
-### 5.1 `packages/sdk` (`@capcli/sdk`)
+### 5.1 `packages/protocol` (`@capcli/protocol`)
 
-Zero dependencies. Pure core across all files except `runner.wire.ts` (which forbids `Bun`, `Date`, `crypto`, `fetch`, `fs`). Sources under `src/` are embedded verbatim into `packages/cli/assets/sdk/` and materialized into user `.capcli/public/sdk/`.
+Zero dependencies. 100% pure across all `src/` files (including `*.wire.ts`). Single source of truth for shared primitive contracts, interfaces, types, and frozen constants consumed by all workspace packages; embedded into `packages/cli/assets/protocol/`.
+
+```text
+packages/protocol/
+├── package.json
+├── src/
+│   ├── index.ts                 # Pure export barrel
+│   ├── wire.types.ts            # DiagnosticCode/Domain/ExitCode (SSOT), Envelope, Affordance, Effect (5), Signal (16), JcsValue, TurnEnvelope/Result
+│   ├── schema.types.ts          # SchemaNode AST, phantom TS carriers, @pii/@secret/@volatile/@noise/@ref/index/doc metadata
+│   ├── cell.types.ts            # CellManifest, CellContext, TurnHandler, Upcaster, Fixture, Transition, ViewFenceSpec
+│   ├── resource.types.ts        # ResourceSpec, EndpointRef, VaultRef, HttpOpSpec, WebhookSpec, OpenApiLockSpec, IoReply
+│   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
+│   ├── system.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, ChangeClass, RiskCard, RegistryJson, OutputMode
+│   └── constants.wire.ts        # Frozen SSOT constants (DIAGNOSTIC_CODES, EXIT_CODES, FROZEN_LIMITS, UNIVERSAL_FLAGS, BANNED_FLAGS, TOKEN_CAGE)
+└── test/
+    └── protocol.test.ts
+```
+
+### 5.2 `packages/sdk` (`@capcli/sdk`)
+
+Depends solely on `@capcli/protocol` (zero external npm dependencies). Pure core across all files except `runner.wire.ts` (which forbids `Bun`, `Date`, `crypto`, `fetch`, `fs`). Sources under `src/` are embedded verbatim into `packages/cli/assets/sdk/` and materialized into user `.capcli/public/sdk/`.
 
 ```text
 packages/sdk/
 ├── package.json
 ├── src/
 │   ├── index.ts                 # Exports DSL, schema, JCS, HMAC, runner, and closed types
-│   ├── wire.types.ts            # DiagnosticCode/Domain/ExitCode (SSOT), Envelope, Affordance, Effect (5), Signal (16), JcsValue, TurnEnvelope/Result
-│   ├── schema.types.ts          # SchemaNode AST, phantom TS carriers, @pii/@secret/@volatile/@noise/@ref/index/doc metadata
-│   ├── cell.types.ts            # CellBuilder<TMode, TState, TMessages>, CellManifest, CellContext, TurnHandler, Upcaster, Fixture, Transition
-│   ├── resource.types.ts        # ResourceSpec, EndpointRef, VaultRef, HttpOpSpec, WebhookSpec, OpenApiLockSpec, IoReply
-│   ├── scenario.types.ts        # ScenarioSpec, ScenarioHarness
+│   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder)
 │   ├── jcs.core.ts              # Strict RFC 8259/8785 parser (zero JSON.parse `any`) + canonical JCS encoder (rejects undefined/NaN/Infinity/BigInt/-0)
 │   ├── hmac.core.ts             # Zero-dep pure-TS synchronous SHA-256 + HMAC(permit_id, signal_id, op_seq) for deterministic ctx.uuid()
 │   ├── schema.core.ts           # Static `s.*` builder (hardcodes additionalProperties: false, s.ref, s.ioReply, modifiers)
@@ -165,19 +180,18 @@
     └── runner.test.ts
 ```
 
-### 5.2 `packages/engine` (`@capcli/engine`)
+### 5.3 `packages/engine` (`@capcli/engine`)
 
-Depends strictly on `@capcli/sdk`. Owns `capcli.db`, closed JSON Schema validation, `Permit` verification, `View` RO pool, dispatcher/worker execution, `Io` HTTP driver, webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.
+Depends strictly on `@capcli/protocol` and `@capcli/sdk`. Owns `capcli.db`, closed JSON Schema validation, `Permit` verification, `View` RO pool, dispatcher/worker execution, `Io` HTTP driver, webhook ingress, privacy scrubbers, SQLite `blobs`, lifecycle/GC, and `WalMirror`. Holds zero UX copy, zero build tooling, zero `pending_applies` policy logic, zero `@dyffr` read-sync state.
 
 ```text
 packages/engine/
 ├── package.json
 ├── src/
 │   ├── index.ts
-│   ├── config.types.ts          # SystemManifest, InstanceConfig, EndpointBinding, MirrorConfig, FrozenLimits
 │   ├── store.types.ts           # Table rows: cells, signals, dedup_keys, io_outbox, blobs, blob_refs, bundles, permits, journal, runtime_meta
-│   ├── driver.types.ts          # ViewDefinition, ViewEnvelope, ViewFenceSpec, IoExecutionResult, WebhookEvent, MirrorHead
+│   ├── driver.types.ts          # ViewDefinition, ViewEnvelope, IoExecutionResult, WebhookEvent, MirrorHead
-│   ├── errors.core.ts           # Typed EngineError subclasses + closed exit/domain mapping (SSOT)
+│   ├── errors.core.ts           # Typed EngineError subclasses using @capcli/protocol diagnostic/exit SSOT
 │   ├── json-schema.core.ts      # Zero-codegen JSON Schema evaluator over closed SchemaNode & JcsValue (`unknown` boundary param allowed)
 │   ├── permit.core.ts           # Wildcard rights matcher (`send:`, `view:`, `io:`, `approve:`), scope narrowing, taint propagation, budget math
 │   ├── fence.core.ts            # `expected_epoch` & `view_fence` window containment + `@fence-cols` validator
@@ -204,16 +218,16 @@
     └── mirror.test.ts
 ```
 
-### 5.3 `packages/governance` (`@capcli/governance`)
+### 5.4 `packages/governance` (`@capcli/governance`)
 
-Depends on `@capcli/sdk` and `@capcli/engine`. Owns offline `verify` Stages 1–6 + Stage 7 `golden` diff, OpenAPI 3.0/3.1 build-time sync, `pending_applies` repository (writes without bumping `runtime_meta.write_seq`), `apply` cutover matrix, and the 5-denial thrash circuit-breaker.
+Depends on `@capcli/protocol`, `@capcli/sdk`, and `@capcli/engine`. Owns offline `verify` Stages 1–6 + Stage 7 `golden` diff, OpenAPI 3.0/3.1 build-time sync, `pending_applies` repository (writes without bumping `runtime_meta.write_seq`), `apply` cutover matrix, and the 5-denial thrash circuit-breaker.
 
 ```text
 packages/governance/
 ├── package.json                 # Includes runtime dependency `"typescript"` for compiler API verification
 ├── assets/
 │   └── ts-lib/                  # [gitignored] Embedded `typescript/lib/lib.(es|decorators)*.d.ts` for `$bunfs`
 ├── src/
 │   ├── index.ts
-│   ├── verify.types.ts          # SourceArchive, VerifyReport, VerifyStageResult, RegistryJson, ChangeClass, RiskCard
+│   ├── verify.types.ts          # SourceArchive, VerifyReport, VerifyStageResult
 │   ├── apply.types.ts           # PendingApplyRow, ApplyResult, OpenApiOpLock
 │   ├── ast-purity.core.ts       # TS AST bans, complexity/LOC/message/right/index ceilings, `--slice` check, `--infer-rights`, `fix_hint` patches
 │   ├── sql-proof.core.ts        # Zero-dep SQL tokenizer/whitelist (`SELECT`/`WITH` only), `@secret` projection ban, `@volatile` propagation, `:scope_key`/keyset proof
@@ -234,16 +248,17 @@
     └── apply-thrash.test.ts
 ```
 
-### 5.4 `packages/cli` (`@capcli/cli`)
+### 5.5 `packages/cli` (`@capcli/cli`)
 
-Depends on `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, and external `@dyffr/{codec,viewsig,merkle,cli,mcp}`. Owns `TransportApp`, CLI/MCP adapters, `surface_sync.db`, default operational SQL views, `SKILL.md` generation + Stage 7 Surface conformance, `RpcTransport`, `lstat`/`O_NOFOLLOW` client workspace archival, and the compiled binary entrypoint.
+Depends on `@capcli/protocol`, `@capcli/sdk`, `@capcli/engine`, `@capcli/governance`, and external `@dyffr/{codec,viewsig,merkle,cli,mcp}`. Owns `TransportApp`, CLI/MCP adapters, `surface_sync.db`, default operational SQL views, `SKILL.md` generation + Stage 7 Surface conformance, `RpcTransport`, `lstat`/`O_NOFOLLOW` client workspace archival, and the compiled binary entrypoint.
 
 ```text
 packages/cli/
 ├── package.json                 # Runtime deps: `@capcli/*` + `@dyffr/{codec,viewsig,merkle,cli,mcp}`
 ├── assets/
+│   ├── protocol/                # [gitignored] Embedded mirror of `packages/protocol/src/` for `init`/`up` materialization
 │   └── sdk/                     # [gitignored] Embedded mirror of `packages/sdk/src/` for `init`/`up` materialization
 ├── src/
 │   ├── index.ts                 # Pure export barrel AND `bun build --compile` target (`dist/capcli`)
-│   ├── surface.types.ts         # ParsedCommand, OutputMode, SyncCacheState, RpcFrame, SurfaceContext
+│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext
 │   ├── flags.core.ts            # 13 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing
 │   ├── default-views.core.ts    # Surface-shipped SQL: `overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`
 │   ├── fence-map.core.ts        # `--if-state` / `_sync.if_state` parser, implicit `@fence-cols` injection, Engine `view_fence` lowering
@@ -276,8 +291,9 @@
 ```text
 scripts/build-packages.ts
   1. Topological Bun.build (ESM, packages: "external", external sourcemaps) + tsc --emitDeclarationOnly:
-       packages/sdk -> packages/engine -> packages/governance -> packages/cli
+       packages/protocol -> packages/sdk -> packages/engine -> packages/governance -> packages/cli
   2. Embed static build-time assets:
+       packages/protocol/src/**/*                       -> packages/cli/assets/protocol/
        packages/sdk/src/**/*                            -> packages/cli/assets/sdk/
        node_modules/typescript/lib/lib.(es|decorators)* -> packages/governance/assets/ts-lib/
   3. `bun build packages/cli/src/index.ts --compile --outfile dist/capcli`
@@ -315,9 +331,10 @@
     │   └── archive/                   # Cold sealed journal `journal_<from>_<to>.sqlite.zst`
     ├── public/                        # 0755 capcli:capcli (RO to agent UID; `capcli.sock` 0666)
     │   ├── bundles/<bundle_sha256>/   # Ephemeral hydrated cache (`registry.json`, pre-bundled `cells/*.js`, `contracts.d.ts`)
+    │   ├── protocol/                  # Materialized `@capcli/protocol` sources
     │   ├── sdk/                       # Materialized `@capcli/sdk` sources + promoted `contracts.d.ts`
     │   └── capcli.sock                # Local `unix://` RPC socket
-    └── worktree/                      # Agent-local slice/sync state (`sdk/`, local `contracts.d.ts`, `surface_sync.db`)
+    └── worktree/                      # Agent-local slice/sync state (`protocol/`, `sdk/`, local `contracts.d.ts`, `surface_sync.db`)
 ```
 
 ---
@@ -326,6 +343,5 @@
 
 Before scaffolding `packages/*`, these exact gaps exist in the root repository configuration:
 
-1. **`.github/CODEOWNERS`:** Lists `/packages/sdk/`, `/packages/engine/`, and `/packages/governance/`, omitting `/packages/cli/`. Add `/packages/cli/ @maintainers`.
-2. **Unmaterialized packages & runtime lock:** `packages/{sdk,engine,governance,cli}` do not yet exist on disk, and `@dyffr/{codec,viewsig,merkle,cli,mcp}` + runtime `typescript` are not yet resolved in `packages/*/package.json` and `bun.lock`.
-3. **`knip.json` runtime check:** Once `packages/cli/src/index.ts` is created, verify `knip --no-progress` treats exported `runCli`/app entries cleanly without adding non-scaffold entries to `knip.json` `ignore`.
+1. **Unmaterialized packages & runtime lock:** `packages/{protocol,sdk,engine,governance,cli}` do not yet exist on disk, and `@dyffr/{codec,viewsig,merkle,cli,mcp}` + runtime `typescript` are not yet resolved in `packages/*/package.json` and `bun.lock`.
+2. **`knip.json` runtime check:** Once `packages/cli/src/index.ts` is created, verify `knip --no-progress` treats exported `runCli`/app entries cleanly without adding non-scaffold entries to `knip.json` `ignore`.
```

---

### Post-Patch Invariants Preserved
- `scripts/gate/boundaries.ts`: `validatePackageImport` stays at 11 branches (ceiling 12); `checkPkgExternalRule` isolates `@capcli/protocol`'s zero-import rule at 4 branches.
- `scripts/gate/types.ts`: all new exports (`ZERO_EXT_DEP_PKGS`) have explicit annotations satisfying `isolatedDeclarations`.
- `scripts/gate/quality-checks.ts`: `SSOT_DIRS` narrows exclusively to `packages/protocol/src/`, preventing diagnostic-code drift in `sdk`, `engine`, `governance`, or `cli`.
