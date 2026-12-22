# `workorder.md` — Parallel CI/CD & Quality Gate Bootstrap (4 Agents)

**Source:** `patches/dyffr.cicd.md` (29 files)  
**Target:** `capcli` workspace (`packages/{sdk,engine,governance,cli}`)  
**Rule:** Zero overlap across agents. Each agent extracts **only** its `OWNED` files programmatically, applies targeted `capcli` deltas, and leaves `packages/*` runtime code untouched. **Self-hosting rule:** every edited `scripts/**/*.ts` file must pass `gate.ts` itself (0 comments, `≤ 250` lines/file, `≤ 35` statements/fn, `≤ 12` branches/fn, 0 `any`, 0 `!`, 0 non-`const` `as`, 0 unused exports, 0 `jscpd` clones).

---

## Pre-Defined Shared Contracts (Locked Before Spawn)

Agents 2, 3, and 4 MUST preserve existing function exports consumed by `scripts/gate.ts`. Agent 2 MUST add and export these exact helpers from `scripts/gate/types.ts` (read-only contract for Agents 3 & 4):

```ts
export function isPackageAsset(relPath: string): boolean; // /^packages\/[^/]+\/assets\//.test(relPath)
export function isForbiddenPkgDep(pkgKey: string, specifier: string): string | null;
export function isPureCoreTarget(pkg: PackageContext | null, relPath: string): boolean;
```

- `isPureCoreTarget` returns `true` iff `isProductSrc(relPath)` and (`relPath.endsWith(".core.ts")` OR (`pkg?.isPure === true && !relPath.endsWith(".wire.ts")`)).
- `isForbiddenPkgDep`:
  - `@capcli/sdk`, `@capcli/engine`, `@capcli/governance` → reject `@dyffr/*`, `cbor*`, `blake3*`.
  - `@capcli/cli` → reject `@dyffr/store*`, `@dyffr/wal`, `@dyffr/gate`.

---

## Programmatic Extraction Snippet (Parameterized per Agent)

Each agent runs this exact Bun one-liner substituting its own `OWNED` array (zero write contention):

```bash
bun -e '
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
const OWNED = new Set([/* AGENT_FILE_LIST */]);
const raw = await Bun.file("patches/dyffr.cicd.md").text();
const parts = raw.split(/^--- ([^\n]+) ---\r?\n\r?\n/m);
for (let i = 1; i < parts.length; i += 2) {
  const rel = (parts[i] ?? "").trim();
  if (!OWNED.has(rel)) continue;
  mkdirSync(dirname(rel), { recursive: true });
  const body = (parts[i + 1] ?? "").replace(/\r?\n+$/, "\n");
  await Bun.write(rel, body);
  if (rel === ".githooks/pre-commit") chmodSync(rel, 0o755);
}
console.log("extracted", OWNED.size, "files");
'
```

---

## Agent 1 — Root Manifests, Tooling Config & GitHub Actions (12 Files)

**`OWNED`:**
`[".gitattributes", ".gitignore", ".githooks/pre-commit", ".jscpd.json", "biome.json", "bunfig.toml", "knip.json", "package.json", "tsconfig.base.json", ".github/CODEOWNERS", ".github/actions/setup-bun/action.yml", ".github/workflows/ci.yml"]`

**Targeted Edits:**
1. **`package.json`:**
   - `"name": "capcli-monorepo"`, `"workspaces": ["packages/*"]`.
   - `"engines": { "bun": ">=1.2.15" }` (drop `-canary`).
   - Replace `compile:shop`, `compile:sqlite`, `compile` with `"compile": "bun build packages/cli/src/index.ts --compile --outfile dist/capcli"`.
2. **`tsconfig.base.json` & `knip.json`:**
   - Remove `examples/*` everywhere; keep `packages/*` and `scripts/*`.
3. **`.gitignore`:**
   - Replace `core/target/` with `.capcli/` and `packages/*/assets/`.
4. **`.jscpd.json` & `bunfig.toml`:**
   - `.jscpd.json`: replace `**/core/target/**` with `**/packages/*/assets/**`.
   - `bunfig.toml`: `coveragePathIgnorePatterns = ["scripts/**", "packages/*/assets/**"]`, `timeout = 15000`.
5. **`biome.json`:**
   - `files.ignore`: replace `"core/target"` with `".capcli"`, `"packages/*/assets"`.
   - `overrides[0].include`: `["scripts/**/*.ts", "packages/cli/src/channel.wire.ts", "packages/cli/src/mcp.wire.ts", "packages/sdk/src/runner.wire.ts"]`.
6. **`.github/CODEOWNERS`:**
   - Drop `/spec/`, `/core/`; add `/packages/sdk/`, `/packages/engine/`, `/packages/governance/`.
7. **`.github/actions/setup-bun/action.yml`:**
   - Pin stable Bun GA (`bun-version: "1.2.15"` — NOT `canary`), remove `-canary.` grep, remove `examples/*/package.json` from cache key.
8. **`.github/workflows/ci.yml`:**
   - `gate`: remove `spec/v1/...` JSON check; update `git diff` export guard path filter to `'packages/*/src/**/*.ts'`.
   - `test`: run on `strategy.matrix.os: [ubuntu-latest, macos-latest]` (removes `core/Cargo.toml` step; tests Linux `SO_PEERCRED` + macOS parity).
   - `build`: check reproducibility hash over `packages/*/dist/**/*` + `dist/capcli`; verify `< 160MB`; run invalid-flag JSON check (`./dist/capcli --__capcli_invalid_flag__` exits `1` with JSON diagnostic `code` on stderr; `--format compact|json|human` is the output flag, no `--json`); add **no-bun standalone `$bunfs` smoke gate** (`PATH="/usr/bin:/bin"` in temp dir running `dist/capcli init --seed`, `dist/capcli verify`, `dist/capcli status`).

---

## Agent 2 — Build Pipeline, Test Harness & Gate Core/Types (7 Files)

**`OWNED`:**
`["scripts/shared.ts", "scripts/build-packages.ts", "scripts/test-invariants.ts", "scripts/test-preload.ts", "scripts/gate.ts", "scripts/gate/types.ts", "scripts/gate/scaffolds.ts"]`

**Targeted Edits:**
1. **`scripts/build-packages.ts`:**
   - `BUILD_ORDER = ["sdk", "engine", "governance", "cli"]`.
   - Add `emitEmbeddedAssets(rootDir)`: copy `packages/{protocol,sdk,contracts}/src` sources to `packages/surface/assets/{protocol,sdk,contracts}/` and TypeScript `lib.*.d.ts` from `node_modules/typescript/lib` to `packages/governance/assets/ts-lib/` with sha256 manifest so `$bunfs` embedding works deterministically with zero tracked `git` noise.
2. **`scripts/test-invariants.ts` & `scripts/test-preload.ts`:**
   - Rename `dyffr-test-` prefix to `capcli-test-`.
3. **`scripts/gate.ts`:**
   - `checkBunRuntime`: enforce `>= 1.2.15` (remove `-canary.` / `< 1.4` check).
   - `collectFiles`: skip `.capcli` and `packages/<pkg>/assets` alongside `docs`, `node_modules`, `.git`, `dist`, `coverage`.
4. **`scripts/gate/types.ts`:**
   - `PURE_PACKAGE_DIRS = new Set(["sdk"])`.
   - `TRANSPORT_CONSOLE_ALLOW = new Set(["packages/cli/src/channel.wire.ts", "packages/cli/src/mcp.wire.ts", "packages/sdk/src/runner.wire.ts"])`.
   - `ALLOWED_WORKSPACE_DEPS`:
     - `"@capcli/sdk": []`
     - `"@capcli/engine": ["@capcli/sdk"]`
     - `"@capcli/governance": ["@capcli/sdk", "@capcli/engine"]`
     - `"@capcli/cli": ["@capcli/sdk", "@capcli/engine", "@capcli/governance", "@dyffr/codec", "@dyffr/viewsig", "@dyffr/merkle", "@dyffr/cli", "@dyffr/mcp"]`
   - `isProductSrc`: `packages/<pkg>/src/...` only (drop `examples`).
   - Implement and export `isPackageAsset`, `isForbiddenPkgDep`, `isPureCoreTarget` per **Pre-Defined Shared Contracts** (`@dyffr/*` + `cbor*` + `blake3*` forbidden in `sdk`/`engine`/`governance`; `@dyffr/{store,wal,gate}` forbidden in `cli`).
5. **`scripts/gate/scaffolds.ts`:**
   - Rename `dyffrScaffold` → `capcliScaffold`.
   - Call `isForbiddenPkgDep(pkg.key, dep)` across all `package.json` dependency sections alongside `BANNED_NPM_DEPS` and `ALLOWED_WORKSPACE_DEPS`.

---

## Agent 3 — Boundaries, Layers, Comments & Quality Gates (6 Files)

**`OWNED`:**
`["scripts/gate/boundaries.ts", "scripts/gate/layers.ts", "scripts/gate/layer-contracts.ts", "scripts/gate/comments.ts", "scripts/gate/hash-comments.ts", "scripts/gate/quality-checks.ts"]`

**Targeted Edits:**
1. **`scripts/gate/boundaries.ts`:**
   - Import `isForbiddenPkgDep`, `isPackageAsset`, `isPureCoreTarget` from `./types`.
   - `resolvePackageContext`: match `packages/<pkg>` → `key: "@capcli/${pkgDir}"`, `isPure: PURE_PACKAGE_DIRS.has(pkgDir)` (remove `examples`).
   - `validateLocalImport`: permit `packages/<pkg>/assets/*` imports (for `$bunfs` `lib.*.d.ts` / SDK sources / default `.sql` views) **only** from `*.wire.ts`; reject from `*.core.ts` / `*.types.ts`.
   - `validateWorkspaceImport` / `validatePackageImport`: check `@capcli/*` against `ALLOWED_WORKSPACE_DEPS`, and check every external/workspace specifier (`@dyffr/*`, `cbor*`, `blake3*`) via `isForbiddenPkgDep(ctx.pkg.key, specifier)`.
   - Replace `pkg?.isPure && inSrc` purity checks (`FORBIDDEN_NODE_BARE`, `FORBIDDEN_PURE_GLOBALS`, dynamic `import`/`require`, `Math.random`) with `isPureCoreTarget(ctx.pkg, ctx.relPath)` so every `*.core.ts` across all 4 packages is strictly pure while `packages/sdk/src/runner.wire.ts` retains `stdin`/`stdout`/`stderr` harness access (still forbid `Date`, `Math.random`, `fetch`, `crypto`, `Bun.file`, `Bun.spawn`, `node:fs` in `packages/sdk/src/runner.wire.ts`).
2. **`scripts/gate/layers.ts` & `scripts/gate/layer-contracts.ts`:**
   - Remove `examples` branches; enforce `^packages\/[^/]+\/src\/index\.ts$` pure export barrels everywhere.
3. **`scripts/gate/quality-checks.ts`:**
   - Delete `DYFR`/`DYFI` `ssot-magic` check.
   - Replace `ssot-magic` with `capcli` closed-enum SSoT: forbid re-declaring `"E_PERMIT_INVALID"` / `"E_VERIFY_AST"` / `"E_SECRET_LEAK"` diagnostic strings or exit-code tables outside `@capcli/sdk` / `@capcli/engine` SSoT modules (`packages/sdk/src/` or `packages/engine/src/`).
   - Keep `250`/`400` line limits, `35` statement / `12` branch limits, `no-stubs`, `no-silent-stubs`, `security-sink`, `security-proto`.
4. **`scripts/gate/comments.ts` & `scripts/gate/hash-comments.ts`:**
   - Keep zero-comment gate intact (already skips `.sql` views; `packages/*/assets` skipped in `gate.ts`). Keep line count `<= 250`.

---

## Agent 4 — Type Safety, Purity, Polymorphism & Test Gates (4 Files)

**`OWNED`:**
`["scripts/gate/type-checks.ts", "scripts/gate/type-core.ts", "scripts/gate/pure-checks.ts", "scripts/gate/test-checks.ts"]`

**Targeted Edits:**
1. **`scripts/gate/type-checks.ts` & `scripts/gate/type-core.ts`:**
   - **Exempt `as const`:** In `checkTypeAssertions`, allow `ts.AsExpression` iff `ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === "const"`. Reject all other `as`, `<T>x`, and `!`.
   - **Permit `unknown` strictly on boundary input parameters:** Keep `any` (`SyntaxKind.AnyKeyword`, `TypeFlags.Any`) banned everywhere. Allow `SyntaxKind.UnknownKeyword` and `TypeFlags.Unknown` **only** on `ts.ParameterDeclaration` inside `*.wire.ts` or JCS/JSON-Schema boundary validators (never return types, never `*.types.ts` DTOs, never variables/properties outside narrowing guards).
2. **`scripts/gate/pure-checks.ts`:**
   - Import `isPureCoreTarget` from `./types`.
   - Replace `const isPureSrc = pkg?.isPure && inSrc` with `const isPureSrc = isPureCoreTarget(pkg, relPath)` so `pure-immutability` and `pure-no-module-state` enforce purity across **all `*.core.ts` files repo-wide** (not just `packages/sdk`).
   - Retain `reportMultiFileUnionSwitches` + `4+` `if/else-if` ban (`prefer-polymorphism` — forces `Record<Effect['kind'], ...>` dispatch tables).
3. **`scripts/gate/test-checks.ts`:**
   - Keep strict no-mock (`mock`, `spyOn`, `mock.module` banned), no-skip, no-weak-matcher, and real-assertion enforcement verbatim.

---

## Post-Join Verification Gate (Run Once After All 4 Agents Complete)

```bash
bun install
bun run lint:biome
bun run lint:gate
bun run lint:dead
bun run lint:dry
bun run typecheck
```

**Done criteria:** Zero gate violations across `scripts/**`, zero unused exports in `knip`, zero `jscpd` clones, and `tsc --noEmit -p tsconfig.base.json` exits `0`.
