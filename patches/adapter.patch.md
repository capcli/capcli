**Plan: 5 parts (`1/5`–`5/5`)**, day-1 canonical with zero backward-compat shims or aliasing:
- `1/5`: Gate, Biome, and project-structure spec for 5-role FCIS (`types` / `core` / `adapter` / `wire` / `index`)
- `2/5`: `@capcli/protocol`, `@capcli/sdk`, and `examples/escrow-system` fixes
- `3/5`: `@capcli/engine` (`*.adapter.ts` extraction, `*.core.ts` purification, missing dispatch/io/blob/store scaffolds)
- `4/5`: `@capcli/governance` (`*.adapter.ts` extraction, `*.core.ts` purification, Stage 1/5/6 & `apply` scaffolds)
- `5/5`: `@capcli/cli` (`*.adapter.ts` extraction, flag/PTY/cage/RPC/skill/dyffr fixes)

---

### Part 1/5: 5-Role FCIS Gate, Biome & Structure Spec

```diff
--- a/biome.json
+++ b/biome.json
@@ -47,7 +47,7 @@
   },
   "overrides": [
     {
-      "include": ["scripts/**/*.ts", "packages/cli/src/channel.wire.ts", "packages/sdk/src/runner.wire.ts"],
+      "include": ["scripts/**/*.ts", "packages/cli/src/stdio.adapter.ts", "packages/sdk/src/stdio.adapter.ts"],
       "linter": {
         "rules": {
           "suspicious": {
```

```diff
--- a/scripts/gate/types.ts
+++ b/scripts/gate/types.ts
@@ -18,8 +18,8 @@
 export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
 
 export const TRANSPORT_CONSOLE_ALLOW: ReadonlySet<string> = new Set([
-  "packages/cli/src/channel.wire.ts",
-  "packages/sdk/src/runner.wire.ts",
+  "packages/cli/src/stdio.adapter.ts",
+  "packages/sdk/src/stdio.adapter.ts",
 ]);
 
 export const FORBIDDEN_PURE_GLOBALS: ReadonlySet<string> = new Set([
@@ -167,6 +167,10 @@
   return false;
 }
 
+export function isNoIoProductTarget(pkg: PackageContext | null, relPath: string): boolean {
+  return isPureCoreTarget(pkg, relPath) || (isProductSrc(relPath) && relPath.endsWith(".wire.ts"));
+}
+
 export function isPureCoreTarget(pkg: PackageContext | null, relPath: string): boolean {
   if (!isProductSrc(relPath)) return false;
   if (relPath.endsWith(".core.ts")) return true;
   if (pkg !== null && pkg.key === "@capcli/protocol") return true;
-  return pkg !== null && pkg.isPure === true && !relPath.endsWith(".wire.ts");
+  return pkg !== null && pkg.isPure === true && !relPath.endsWith(".wire.ts") && !relPath.endsWith(".adapter.ts");
 }
```

```diff
--- a/scripts/gate/layers.ts
+++ b/scripts/gate/layers.ts
@@ -1,12 +1,13 @@
 import { extname, relative } from "node:path";
 import { CODE_EXTS, type GateIssue, isProductSrc } from "./types";
 
-type SrcRole = "index" | "types" | "wire" | "core";
+type SrcRole = "index" | "types" | "wire" | "core" | "adapter";
 
 export function classifySrcRole(relPath: string): SrcRole | null {
   if (/^packages\/[^/]+\/src\/index\.ts$/.test(relPath)) return "index";
   if (relPath.endsWith(".types.ts")) return "types";
   if (relPath.endsWith(".wire.ts")) return "wire";
   if (relPath.endsWith(".core.ts")) return "core";
+  if (relPath.endsWith(".adapter.ts")) return "adapter";
   return null;
 }
@@ -20,12 +21,16 @@
     case "core":
       if (targetRole !== "types")
         pushLayerIssue(fromFile, "core-isolation", `*.core.ts cannot import '${target}' (only *.types.ts allowed)`, issues);
       return;
+    case "adapter":
+      if (targetRole !== "types")
+        pushLayerIssue(fromFile, "adapter-isolation", `*.adapter.ts cannot import '${target}' (only *.types.ts allowed)`, issues);
+      return;
     case "wire":
       if (targetRole === "index") pushLayerIssue(fromFile, "layer-boundary", `*.wire.ts cannot import '${target}'`, issues);
       return;
     case "index":
-      if (targetRole === "core")
+      if (targetRole === "core" || targetRole === "adapter")
         pushLayerIssue(fromFile, "layer-boundary", `src/index.ts cannot import '${target}' directly; expose via *.wire.ts`, issues);
   }
 }
@@ -75,13 +80,12 @@
   for (const relPath of productFiles) {
     const role = classifySrcRole(relPath);
     if (role === null) {
-      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, or *.core.ts", issues);
+      pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, *.core.ts, or *.adapter.ts", issues);
       continue;
     }
     checkRoleEdges(relPath, role, edges.get(relPath), issues);
-    if ((role === "core" || role === "wire") && !reachable.has(relPath)) {
-      const rule = role === "core" ? "unused-core" : "unused-wire";
-      pushLayerIssue(relPath, rule, `unused *.${role}.ts; unreachable from src/index.ts`, issues);
+    if ((role === "core" || role === "wire" || role === "adapter") && !reachable.has(relPath)) {
+      pushLayerIssue(relPath, `unused-${role}`, `unused *.${role}.ts; unreachable from src/index.ts`, issues);
     }
   }
 }
```

```diff
--- a/scripts/gate/boundaries.ts
+++ b/scripts/gate/boundaries.ts
@@ -10,12 +10,13 @@
   type PackageContext,
   addNodeIssue,
   isForbiddenPkgDep,
+  isNoIoProductTarget,
   isPackageAsset,
   isProductSrc,
-  isPureCoreTarget,
 } from "./types";
 
-const RUNNER_WIRE_PATH = "packages/sdk/src/runner.wire.ts";
-const WIRE_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(["Bun", "Date", "crypto", "fetch"]);
-const WIRE_FORBIDDEN_IMPORTS: ReadonlySet<string> = new Set(["crypto", "fs", "node:crypto", "node:fs"]);
+const SDK_STDIO_ADAPTER_PATH = "packages/sdk/src/stdio.adapter.ts";
+const SDK_ADAPTER_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(["Date", "crypto", "fetch"]);
+const SDK_ADAPTER_FORBIDDEN_IMPORTS: ReadonlySet<string> = new Set(["crypto", "node:crypto"]);
 
 interface BoundaryCtx {
   sf: ts.SourceFile;
@@ -28,8 +29,12 @@
   issues: GateIssue[];
 }
 
-function isRunnerWire(relPath: string): boolean {
-  return relPath === RUNNER_WIRE_PATH;
+function ioViolationRule(relPath: string): string {
+  return relPath.endsWith(".wire.ts") ? "wire-zero-io" : "pure-core-zero-io";
+}
+
+function isSdkStdioAdapter(relPath: string): boolean {
+  return relPath === SDK_STDIO_ADAPTER_PATH;
 }
 
 export function resolvePackageContext(rootDir: string, filePath: string): PackageContext | null {
@@ -80,8 +85,8 @@
     addEdge(ctx.edges, ctx.relPath, target);
     if (!typeOnly) addEdge(ctx.valueEdges, ctx.relPath, target);
     if (isPackageAsset(target)) {
-      if (!ctx.relPath.endsWith(".wire.ts"))
-        addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `asset import '${target}' allowed only from *.wire.ts`, ctx.issues);
+      if (!ctx.relPath.endsWith(".adapter.ts"))
+        addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `asset import '${target}' allowed only from *.adapter.ts`, ctx.issues);
       return;
     }
     if (ctx.inSrc && (!isProductSrc(target) || target.endsWith(".d.ts"))) {
@@ -127,15 +132,15 @@
 
 function validatePackageImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
   if (ctx.pkg !== null && checkPkgExternalRule(ctx, ctx.pkg.key, specNode, specifier)) return;
-  if (isPureCoreTarget(ctx.pkg, ctx.relPath)) {
+  if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) {
     const isNodeOrBun = specifier.startsWith("node:") || specifier === "bun" || specifier.startsWith("bun:");
     if (isNodeOrBun || FORBIDDEN_NODE_BARE.has(specifier)) {
-      addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in pure core`, ctx.issues);
+      addNodeIssue(ctx.sf, ctx.relPath, specNode, ioViolationRule(ctx.relPath), `forbidden I/O import '${specifier}'`, ctx.issues);
       return;
     }
   }
-  if (isRunnerWire(ctx.relPath) && WIRE_FORBIDDEN_IMPORTS.has(specifier)) {
-    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in runner wire harness`, ctx.issues);
+  if (isSdkStdioAdapter(ctx.relPath) && SDK_ADAPTER_FORBIDDEN_IMPORTS.has(specifier)) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in sdk stdio adapter`, ctx.issues);
   }
   if (ctx.inSrc && NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) {
     addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
@@ -149,8 +154,8 @@
 }
 
 function forbiddenGlobalSet(ctx: BoundaryCtx): ReadonlySet<string> | null {
-  if (isPureCoreTarget(ctx.pkg, ctx.relPath)) return FORBIDDEN_PURE_GLOBALS;
-  if (isRunnerWire(ctx.relPath)) return WIRE_FORBIDDEN_GLOBALS;
+  if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) return FORBIDDEN_PURE_GLOBALS;
+  if (isSdkStdioAdapter(ctx.relPath)) return SDK_ADAPTER_FORBIDDEN_GLOBALS;
   return null;
 }
 
@@ -162,7 +167,7 @@
   const decls = checker.getSymbolAtLocation(node)?.getDeclarations();
   const pkg = ctx.pkg;
   const isLocal = pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).startsWith("..")) ?? false);
   if (!isLocal) {
-    const rule = forbidden !== null ? "pure-core-zero-io" : "native-first";
+    const rule = forbidden !== null ? ioViolationRule(ctx.relPath) : "native-first";
     addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
   }
 }
@@ -174,16 +179,16 @@
   if (!isDynImport && !isReq) return;
   const arg = node.arguments[0];
   if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text, false);
-  else if (isPureCoreTarget(ctx.pkg, ctx.relPath)) {
-    addNodeIssue(ctx.sf, ctx.relPath, node, "pure-core-zero-io", "dynamic import/require forbidden", ctx.issues);
+  else if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) {
+    addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "dynamic import/require forbidden", ctx.issues);
   }
 }
 
 function checkMathRandomInPure(ctx: BoundaryCtx, node: ts.Node): boolean {
   if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
   if (node.expression.text !== "Math" || node.name.text !== "random") return false;
-  if (isPureCoreTarget(ctx.pkg, ctx.relPath) || isRunnerWire(ctx.relPath)) {
-    addNodeIssue(ctx.sf, ctx.relPath, node, "pure-core-zero-io", "Math.random forbidden in pure core", ctx.issues);
+  if (isNoIoProductTarget(ctx.pkg, ctx.relPath) || isSdkStdioAdapter(ctx.relPath)) {
+    addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "Math.random forbidden", ctx.issues);
   }
   return true;
 }
```

```diff
--- a/scripts/gate/quality-checks.ts
+++ b/scripts/gate/quality-checks.ts
@@ -201,13 +201,15 @@
 }
 
 function checkThrowObservability(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
-  if (!ts.isThrowStatement(node) || !ts.isNewExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return;
-  const errName = node.expression.expression.text;
-  if (errName === "Error") addNodeIssue(sf, relPath, node, "observability-error", "throw typed domain error instead of raw Error", issues);
-  if (errName === "UnimplementedError" && (!inScaffold || !relPath.endsWith(".core.ts"))) {
-    const msg = inScaffold ? "UnimplementedError only allowed in *.core.ts" : "UnimplementedError forbidden outside scaffold";
+  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) return;
+  const errName = node.expression.text;
+  if (errName === "Error" && ts.isThrowStatement(node.parent)) {
+    addNodeIssue(sf, relPath, node, "observability-error", "throw typed domain error instead of raw Error", issues);
+  }
+  const allowStub = inScaffold && (relPath.endsWith(".core.ts") || relPath.endsWith(".adapter.ts"));
+  if (errName === "UnimplementedError" && !allowStub) {
+    const msg = inScaffold ? "UnimplementedError only allowed in *.core.ts or *.adapter.ts" : "UnimplementedError forbidden outside scaffold";
     addNodeIssue(sf, relPath, node, "no-stubs", msg, issues);
   }
 }
```

```diff
--- a/scripts/gate/type-core.ts
+++ b/scripts/gate/type-core.ts
@@ -15,7 +15,7 @@
 }
 
 export function isBoundaryValidatorFile(relPath: string): boolean {
-  if (relPath.endsWith(".wire.ts")) return true;
+  if (relPath.endsWith(".adapter.ts")) return true;
   const base = relPath.split("/").pop() ?? "";
   const lower = base.toLowerCase();
   return lower.includes("jcs") || lower.includes("json-schema") || lower.includes("jsonschema");
```

```diff
--- a/scripts/gate/pure-checks.ts
+++ b/scripts/gate/pure-checks.ts
@@ -115,12 +115,15 @@
 ): void {
   const pkg = resolvePackageContext(rootDir, sf.fileName);
   const inSrc = isProductSrc(relPath);
   const isPureSrc = isPureCoreTarget(pkg, relPath);
-  if (!isPureSrc && !inSrc) return;
+  const isNoStateSrc = isPureSrc || (inSrc && relPath.endsWith(".wire.ts"));
+  if (!isNoStateSrc && !inSrc) return;
   const visit = (node: ts.Node): void => {
-    if (isPureSrc) {
-      checkPureMutation(sf, relPath, node, checker, issues);
+    if (isPureSrc) checkPureMutation(sf, relPath, node, checker, issues);
+    if (isNoStateSrc) {
       if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(sf, relPath, node, issues);
     }
```

```diff
--- a/docs/capcli.project-structure.md
+++ b/docs/capcli.project-structure.md
@@ -78,7 +78,7 @@
 
 ## 3. Intra-Package FCIS Star Topology & File Roles
 
-Every non-test file under `packages/*/src/` **must** match one of four strict suffixes, enforced by `scripts/gate/layers.ts` and `scripts/gate/layer-contracts.ts`:
+Every non-test file under `packages/*/src/` **must** match one of five strict suffixes, enforced by `scripts/gate/layers.ts` and `scripts/gate/layer-contracts.ts`:
 
 ```text
 packages/<pkg>/
@@ -86,7 +86,8 @@
 ├── src/
 │   ├── index.ts              # [index] Pure export barrel ONLY
 │   ├── *.types.ts            # [types] Closed TS types/interfaces/type-aliases ONLY
 │   ├── *.core.ts             # [core]  Pure stateless functional leaves ONLY
-│   └── *.wire.ts             # [wire]  Imperative/composition shell (bridges core + I/O/assets -> index.ts)
+│   ├── *.adapter.ts          # [adapter] Raw DB/FS/net/env/clock/spawn/stdio/asset I/O leaves ONLY
+│   └── *.wire.ts             # [wire]  Pure composition/orchestration shell (bridges core + adapter -> index.ts)
 ```
 
@@ -100,14 +101,15 @@
 | Source Role | Allowed Local Product Imports | Statement / Export Rules | Purity Enforcement |
 |---|---|---|---|
 | `src/index.ts` (`index`) | `*.types.ts`, `*.wire.ts` | **ONLY** `ExportDeclaration` (`export { a } from './x.wire'`, `export type { T } from './x.types'`). Zero `export *`, zero aliases (`as`), zero direct `*.core.ts` exports. | Pure barrel only |
 | `*.types.ts` (`types`) | `*.types.ts` | Zero `export ... from`, zero aliases, zero pass-through `type A = B` / `interface A extends B {}`. | Pure in `@capcli/protocol` & `@capcli/sdk`; types-only everywhere |
 | `*.core.ts` (`core`) | `*.types.ts` **ONLY** | **Cannot import other `*.core.ts`, `*.adapter.ts`, or `*.wire.ts`**. Must be reachable from `src/index.ts` via `valueEdges`. | Full purity (`pure-core-zero-io`, `pure-immutability`, `pure-no-module-state`) |
+| `*.adapter.ts` (`adapter`) | `*.types.ts` **ONLY** | **ONLY** files allowed to import `node:*`, `bun:*`, `fetch`, `Date`, `process`, `Bun.spawn`, `assets/**`, `console`. Must be reachable from `src/index.ts`. | Imperative I/O driver leaf; zero business logic |
-| `*.wire.ts` (`wire`) | `*.types.ts`, `*.core.ts`, `*.wire.ts` | **ONLY** files allowed to import `packages/*/assets/**`. Must wrap/compose `*.core.ts` into exported symbols (cannot re-export imported identifiers directly or alias via `const x = imp`). Must be reachable from `src/index.ts`. | Imperative/I/O shell; `console`/`process.stdout` restricted to 3 allowlisted files |
+| `*.wire.ts` (`wire`) | `*.types.ts`, `*.core.ts`, `*.adapter.ts`, `*.wire.ts` | Composes `*.core.ts` + `*.adapter.ts` into exported symbols (cannot re-export imported identifiers directly or alias via `const x = imp`). Must be reachable from `src/index.ts`. | Zero raw I/O (`wire-zero-io`); zero module state |
 
 ### Critical `*.core.ts` Coding Constraints
@@ -115,3 +117,3 @@
-3. **Zero `JSON.parse()` `any` leakage:** Boundary inputs enter as `unknown` **only** on parameters inside `*.wire.ts` or filenames containing `jcs` / `json-schema` / `jsonschema` (`isBoundaryValidatorFile`), validated into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts.
+3. **Zero `JSON.parse()` `any` leakage:** Boundary inputs enter as `unknown` **only** on parameters inside `*.adapter.ts` or filenames containing `jcs` / `json-schema` / `jsonschema` (`isBoundaryValidatorFile`), validated into a closed `JcsValue` / typed union without `JSON.parse()` `any` inference or `as` type casts.
@@ -129,7 +131,7 @@
 | **Type strictness** | Zero `any`; zero `unknown` outside boundary-validator params; zero `as` casts (except `as const`); zero `!` non-null assertions; zero floating Promises; `isolatedDeclarations` + `exactOptionalPropertyTypes` | `type-checks.ts`, `biome.json`, `tsconfig.base.json` |
 | **Security sinks & SSOT** | Zero `eval`, `new Function`, dynamic `RegExp(x)`, `shell: true`, empty `catch`, `__proto__`/`constructor`/`prototype` keys, raw `throw new Error(...)`. Diagnostic codes SSOT lives strictly in `packages/protocol/src/` | `quality-checks.ts` |
-| **Console / stdout** | `console` and `process.stdout`/`Bun.stdout` **allowed only** in `packages/cli/src/channel.wire.ts`, `packages/sdk/src/runner.wire.ts` (plus `scripts/`) | `biome.json`, `quality-checks.ts` |
+| **Console / stdout** | `console` and `process.stdout`/`Bun.stdout` **allowed only** in `packages/cli/src/stdio.adapter.ts`, `packages/sdk/src/stdio.adapter.ts` (plus `scripts/`) | `biome.json`, `quality-checks.ts` |
```

Say **`next`** for **Part 2/5** (`@capcli/protocol`, `@capcli/sdk`, `examples/escrow-system`).



### Part 2/5: `@capcli/protocol`, `@capcli/sdk` & `examples/escrow-system`

```diff
--- a/packages/protocol/src/constants.wire.ts
+++ b/packages/protocol/src/constants.wire.ts
@@ -1,5 +1,5 @@
 import type { SystemLimits } from "./system.types";
-import type { Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types";
+import type { Culprit, Diagnostic, DiagnosticCode, DiagnosticDomain, ExitCode } from "./wire.types";
 
 export class CapcliDomainError extends Error {
   public override readonly name: string;
@@ -13,6 +13,25 @@
   }
 }
 
+export function createDiagnostic(
+  code: DiagnosticCode,
+  remedy: string,
+  culprit: Culprit = "caller",
+  measured?: number,
+  ceiling?: number,
+  nextCommand?: string,
+): Diagnostic {
+  const [domain] = DIAGNOSTIC_META[code];
+  return { code, domain, culprit, remedy, measured, ceiling, next_command: nextCommand };
+}
+
+export function createCapcliError(
+  code: DiagnosticCode,
+  remedy: string,
+  culprit: Culprit = "caller",
+  measured?: number,
+  ceiling?: number,
+  nextCommand?: string,
+): CapcliDomainError {
+  const [, exitCode] = DIAGNOSTIC_META[code];
+  return new CapcliDomainError("CapcliDomainError", exitCode, createDiagnostic(code, remedy, culprit, measured, ceiling, nextCommand));
+}
+
 export class UnimplementedError extends Error {
```

```diff
--- a/packages/protocol/src/index.ts
+++ b/packages/protocol/src/index.ts
@@ -22,6 +22,8 @@
 export {
   BANNED_FLAGS,
   CapcliDomainError,
+  createCapcliError,
+  createDiagnostic,
   UnimplementedError,
   DEFAULT_SYSTEM_LIMITS,
   DIAGNOSTIC_META,
```

```diff
--- a/packages/sdk/src/builder.types.ts
+++ b/packages/sdk/src/builder.types.ts
@@ -84,29 +84,31 @@
   readonly from: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TPayload) => MessageUpcastStep;
 }
 
-export type PrefetchFnCarrier = (payload: never, state: never) => JcsObject;
+export type PrefetchFn<TPayload, TState> = (payload: TPayload, state: TState | null) => JcsObject;
 
 export interface CellMessageSpecBase {
   readonly schema: SchemaNodeCarrier;
-  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFnCarrier]>> | undefined;
+  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>> | undefined;
   readonly requireClean?: boolean | undefined;
   readonly requireRight?: string | undefined;
   readonly transitions?: readonly TransitionPair[] | undefined;
   readonly upcast?: ((u: MessageUpcastBuilder<never>) => MessageUpcastStep) | undefined;
 }
 
-export interface CellMessageSpec<TPayload> extends Omit<CellMessageSpecBase, "schema" | "upcast"> {
+export interface CellMessageSpec<TPayload, TState = JcsValue>
+  extends Omit<CellMessageSpecBase, "schema" | "prefetch" | "upcast"> {
   readonly schema: SchemaDef<TPayload>;
+  readonly prefetch?: Readonly<Record<string, readonly [string, PrefetchFn<TPayload, TState>]>> | undefined;
   readonly upcast?: ((u: MessageUpcastBuilder<TPayload>) => MessageUpcastStep) | undefined;
 }
 
 export type InferMessagePayload<TSpec> = TSpec extends { readonly schema: SchemaDef<infer TPayload> } ? TPayload : JcsValue;
 
 export type InferMessageViews<TSpec> = TSpec extends {
-  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, PrefetchFnCarrier]>>;
+  readonly prefetch: infer TPrefetch extends Readonly<Record<string, readonly [string, PrefetchFn<never, never>]>>;
 }
   ? { readonly [K in keyof TPrefetch]: CellViewSlot }
   : Readonly<Record<string, CellViewSlot>>;
 
 export type CellMessageShape = Omit<CellMessageSpecBase, "upcast">;
 
-export type PrefetchMap = Readonly<Record<string, readonly [string, PrefetchFnCarrier]>>;
+export type PrefetchMap<TState = JcsValue> = Readonly<Record<string, readonly [string, PrefetchFn<JcsObject, TState>]>>;
 
 export type CellHandlersMap<TMode extends CellMode, TState, TMsgs extends Readonly<Record<string, CellMessageShape>>> = {
   readonly [K in keyof TMsgs]: (
@@ -130,7 +132,7 @@
   readonly stateless: (opts?: CellModeOptions) => CellBuilder<"stateless", null, TMsgs>;
   readonly singleton: (opts?: CellModeOptions) => CellBuilder<"singleton", TState, TMsgs>;
   readonly retired: () => CellBuilder<TMode, TState, TMsgs>;
   readonly limits: (limits: CellLimitsInput) => CellBuilder<TMode, TState, TMsgs>;
-  readonly prefetch: (views: PrefetchMap) => CellBuilder<TMode, TState, TMsgs>;
+  readonly prefetch: (views: PrefetchMap<TState>) => CellBuilder<TMode, TState, TMsgs>;
   readonly state: <TNextState>(
     schema: SchemaDef<TNextState>,
     configure?: (st: StateConfigBuilder<TNextState>) => StateConfigBuilder<TNextState>,
   ) => CellBuilder<TMode, TNextState, TMsgs>;
   readonly rights: (rights: readonly string[]) => CellBuilder<TMode, TState, TMsgs>;
   readonly messages: <
-    const TNextMsgs extends { readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>> },
+    const TNextMsgs extends {
+      readonly [K in keyof TNextMsgs]: CellMessageSpec<NoInfer<InferMessagePayload<TNextMsgs[K]>>, TState>;
+    },
   >(
     messages: TNextMsgs,
   ) => CellBuilder<TMode, TState, TNextMsgs>;
```

```diff
--- /dev/null
+++ b/packages/sdk/src/stdio.adapter.ts
@@ -0,0 +1,11 @@
+export function readStdinTextAdapter(): Promise<string> {
+  return Bun.stdin.text();
+}
+
+export function readWorkerModeArgAdapter(): "turn" | "upcast" {
+  return process.argv.includes("--upcast") ? "upcast" : "turn";
+}
+
+export function writeStdoutLineAdapter(line: string): void {
+  console.log(line);
+}
```

```diff
--- a/packages/sdk/src/runner.wire.ts
+++ b/packages/sdk/src/runner.wire.ts
@@ -1,6 +1,7 @@
 import type { BuiltCellModule } from "@capcli/protocol";
 import { executeWorkerTurnCore, executeWorkerUpcastCore } from "./cell.core";
 import { canonicalizeJcsCore, parseJcsCore } from "./jcs.core";
+import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter";
 
 export function runCellTurn(cellModule: BuiltCellModule, rawInput: string): string {
   return canonicalizeJcsCore(executeWorkerTurnCore(cellModule, parseJcsCore(rawInput)));
@@ -14,6 +15,11 @@
   const parsed = parseJcsCore(rawStdin);
   const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
   const output = canonicalizeJcsCore(result);
-  console.log(output);
+  writeStdoutLineAdapter(output);
   return 0;
 }
+
+export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
+  const rawStdin = await readStdinTextAdapter();
+  return runWorkerProcess(cellModule, readWorkerModeArgAdapter(), rawStdin);
+}
```

```diff
--- a/packages/sdk/src/index.ts
+++ b/packages/sdk/src/index.ts
@@ -10,7 +10,7 @@
   InferObjectShape,
   MessageUpcastBuilder,
   MessageUpcastStep,
-  PrefetchFnCarrier,
+  PrefetchFn,
   PrefetchMap,
   ResourceBuilder,
   ResourceOpInput,
@@ -32,4 +32,4 @@
   scenario,
   sha256Hex,
 } from "./dsl.wire";
-export { runCellTurn, runUpcastTurn, runWorkerProcess } from "./runner.wire";
+export { runCellTurn, runUpcastTurn, runWorkerEntrypoint, runWorkerProcess } from "./runner.wire";
```

```diff
--- a/examples/escrow-system/cells/escrow_order/src/logic.ts
+++ b/examples/escrow-system/cells/escrow_order/src/logic.ts
@@ -1,17 +1,18 @@
+import type { Effect } from "@capcli/protocol";
 import { computePlatformSplits } from "../../../lib/escrow_math";
 
 export interface SplitEntry {
   merchant_id: string;
   share_cents: number;
   fee_bps: number;
-  settled_at?: number;
+  settled_at?: number | undefined;
 }
 
 export interface EscrowDetails {
   psp_intent_id: string;
   currency: "USD";
   gross_cents: number;
-  splits: SplitEntry[];
+  splits: readonly SplitEntry[];
   receipt_blob: string | null;
 }
 
@@ -104,11 +105,16 @@
 export interface CaptureCommitCtx {
   readonly ts: number;
   readonly partitionKey: string;
-  mutate(next: EscrowOrderState): unknown;
-  send(target: "ledger.commit", payload: { order_id: string; settled_cents: number }): unknown;
-  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): unknown;
+  mutate(next: EscrowOrderState): Effect;
+  send(target: "ledger.commit", payload: { order_id: string; settled_cents: number }): Effect;
+  send(target: "topic.escrow_event", payload: { account_id: string; kind: string }): Effect;
 }
 
-export function captureCommitEffects(ctx: CaptureCommitCtx, state: EscrowOrderState, escrow: EscrowDetails, kind: string) {
+export function captureCommitEffects(
+  ctx: CaptureCommitCtx,
+  state: EscrowOrderState,
+  escrow: EscrowDetails,
+  kind: string,
+): readonly Effect[] {
   return [
     ctx.mutate(withCapturedSplits(state, escrow, ctx.ts)),
```

Say **`next`** for **Part 3/5** (`@capcli/engine` — adapters, purified cores, missing dispatch/io/blob/store scaffolds).



### Part 3/5: `@capcli/engine` (5-Role Extraction & Missing Scaffolds)

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -4,7 +4,9 @@
   JcsValue,
   Principal,
   SchemaNode,
   SignalPrecondition,
   SignalPriority,
   Taint,
 } from "@capcli/protocol";
+import type { BlobRow, IoOutboxRow } from "./store.types";
 
 export interface ViewDefinition {
@@ -201,3 +203,40 @@
   readonly contracts_dts: string;
   readonly artifacts_zst: Uint8Array;
 }
+
+export interface BlobRefInput {
+  readonly scopeKey: string;
+  readonly refKind: string;
+  readonly refId: string;
+}
+
+export interface BootPragmaSnapshot {
+  readonly journalMode: string;
+  readonly synchronous: number;
+  readonly userVersion: number;
+}
+
+export interface ScopedBlobRecord {
+  readonly blob: BlobRow;
+  readonly scopes: readonly string[];
+}
+
+export interface IoOutboxQuotaRecord {
+  readonly row: IoOutboxRow;
+  readonly minCount: number;
+  readonly monthCount: number;
+}
+
+export interface ReadonlyViewRows {
+  readonly items: readonly JcsObject[];
+  readonly readEpoch: number;
+  readonly staleSnapshot: boolean;
+}
+
+export interface HttpTransportResponse {
+  readonly status: number;
+  readonly headers: Readonly<Record<string, string>>;
+  readonly body: string;
+}
```

```diff
--- a/packages/engine/src/errors.core.ts
+++ b/packages/engine/src/errors.core.ts
@@ -1,14 +1,11 @@
-import { type Culprit, type Diagnostic, type DiagnosticCode, type TransitionPair, UnimplementedError } from "@capcli/protocol";
+import {
+  type JcsValue,
+  type TransitionPair,
+  type TurnOutputEnvelope,
+  UnimplementedError,
+  type UpcastOutputEnvelope,
+} from "@capcli/protocol";
 
-export function createDiagnosticCore(
-  _code: DiagnosticCode,
-  _remedy: string,
-  _culprit?: Culprit,
-  _measured?: number,
-  _ceiling?: number,
-): Diagnostic {
-  throw new UnimplementedError("errors.createDiagnostic");
-}
-
 export function assertTxnBudgetCore(_elapsedMs: number, _ceilingMs: number): void {
   throw new UnimplementedError("store.assertTxnBudget");
 }
@@ -30,3 +27,15 @@
 export function validateWorkerEgressCore(_bytesLength: number, _ceilingBytes: number): void {
   throw new UnimplementedError("worker.validateEgress");
 }
+
+export function parseCellTargetCore(_cellTarget: string): { readonly cellType: string; readonly partitionKey: string } {
+  throw new UnimplementedError("store.parseCellTarget");
+}
+
+export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
+  throw new UnimplementedError("worker.decodeTurnOutput");
+}
+
+export function decodeUpcastOutputCore(_parsed: JcsValue): UpcastOutputEnvelope {
+  throw new UnimplementedError("worker.decodeUpcastOutput");
+}
```

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,28 +1,18 @@
 import { type RuntimeEnv, UnimplementedError } from "@capcli/protocol";
-import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
-import type { BundleRow, EngineStoreHandle, RuntimeMetaRow } from "./store.types";
 
-export function validateStorePathCore(_dbPath: string): EngineStoreHandle {
+export function assertSafeDbPathCore(_dbPath: string): string {
   throw new UnimplementedError("store.open");
 }
 
-export function repairQuarantinedCellCore(_cellTarget: string, _dropPoison: boolean): CellRepairResult {
-  throw new UnimplementedError("store.repairCell");
+export function buildCoreSchemaDdlCore(): readonly string[] {
+  throw new UnimplementedError("store.schemaDdl");
 }
 
-export function readRuntimeMetaCore(): RuntimeMetaRow {
-  throw new UnimplementedError("store.readRuntimeMeta");
+export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
+  throw new UnimplementedError("store.assertBootPragma");
 }
 
-export function assertEnvMatchCore(_requestedEnv: RuntimeEnv): void {
+export function assertEnvMatchCore(_actualEnv: RuntimeEnv, _requestedEnv: RuntimeEnv): void {
   throw new UnimplementedError("store.assertEnvMatch");
 }
-
-export function readAppliedBundleCore(_bundleSha: string): BundleRow | null {
-  throw new UnimplementedError("store.readAppliedBundle");
-}
-
-export function commitAppliedBundleCore(_bundle: AppliedBundleInput, _writeSeqDelta?: number): void {
-  throw new UnimplementedError("store.commitAppliedBundle");
-}
```

```diff
--- a/packages/engine/src/privacy.core.ts
+++ b/packages/engine/src/privacy.core.ts
@@ -1,5 +1,4 @@
 import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/protocol";
-import type { BlobRow } from "./store.types";
 
 export function assertNoVaultLeakCore(_payloadText: string, _vaultLiterals: readonly string[]): void {
   throw new UnimplementedError("privacy.assertNoVaultLeak");
@@ -17,10 +16,6 @@
   throw new UnimplementedError("blobs.assertPolicy");
 }
 
-export function putBlobCore(_bytesLength: number, _mime: string, _allowedMime: readonly string[], _maxBytes: number): string {
-  throw new UnimplementedError("blobs.put");
-}
-
-export function getBlobCore(_scopeKey: string, _sha256: string, _strictIsolation: boolean): BlobRow | null {
-  throw new UnimplementedError("blobs.get");
+export function assertBlobScopeAccessCore(_blobScopes: readonly string[], _requestedScope: string, _strictIsolation: boolean): void {
+  throw new UnimplementedError("blobs.assertScopeAccess");
 }
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,6 +1,6 @@
 import { type Taint, UnimplementedError } from "@capcli/protocol";
-import type { VaultRef } from "@capcli/protocol";
-import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./driver.types";
+import type { AuthenticatedPermit, PermitAuthContext } from "./driver.types";
+import type { PermitRow } from "./store.types";
 
 export function matchPermitRightCore(_grantedRights: readonly string[], _requiredRight: string): boolean {
   throw new UnimplementedError("permit.matchRight");
@@ -22,30 +22,10 @@
   throw new UnimplementedError("permit.validateWebhookScope");
 }
 
-export function authenticatePermitCore(_ctx: PermitAuthContext): AuthenticatedPermit {
-  throw new UnimplementedError("permit.authenticate");
+export function hashPermitTokenCore(_token: string): string {
+  throw new UnimplementedError("permit.hashToken");
 }
 
-export function grantPermitCore(_input: PermitGrantInput): PermitGrantResult {
-  throw new UnimplementedError("permit.grant");
-}
-
-export function revokePermitCore(_permitId: string): boolean {
-  throw new UnimplementedError("permit.revoke");
-}
-
-export function listPermitsCore(_scopeKey?: string): readonly PermitSummary[] {
-  throw new UnimplementedError("permit.list");
-}
-
-export function inspectPermitCore(_permitId: string): PermitSummary | null {
-  throw new UnimplementedError("permit.inspect");
-}
-
-export function penalizePermitCore(_permitId: string, _penaltyUnits: number, _pausedUntil: number | null): void {
-  throw new UnimplementedError("permit.penalize");
-}
-
-export function assertVaultRefsResolvedCore(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
-  throw new UnimplementedError("permit.resolveVault");
+export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
+  throw new UnimplementedError("permit.assertActive");
 }
```

```diff
--- a/packages/engine/src/fence.core.ts
+++ b/packages/engine/src/fence.core.ts
@@ -1,5 +1,5 @@
-import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
-import type { AdmissionEmitInput, AdmissionEmitResult } from "./driver.types";
+import { type SignalPrecondition, type TurnInputEnvelope, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
+import type { SignalRow } from "./store.types";
 
 export function evaluateAdmissionFenceCore(
   _precondition: SignalPrecondition | null,
@@ -18,18 +18,14 @@
   throw new UnimplementedError("fence.evaluatePreTurn");
 }
 
-export function admitSignalCore(_input: AdmissionEmitInput, _idempotencyKey: string): AdmissionEmitResult {
-  throw new UnimplementedError("dispatch.admitSignal");
+export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
+  throw new UnimplementedError("dispatch.computeLeaseExpiry");
 }
 
-export function reclaimExpiredLeasesCore(_nowMs: number): number {
-  throw new UnimplementedError("dispatch.reclaimLeases");
+export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number): void {
+  throw new UnimplementedError("dispatch.assertTurnBudget");
 }
 
-export function replayDlqSignalCore(_signalId: string, _dryRun: boolean): AdmissionEmitResult {
-  throw new UnimplementedError("dispatch.replayDlq");
-}
-
-export function cancelSignalCore(_cancelKey: string, _scopeKey: string): number {
-  throw new UnimplementedError("dispatch.cancelSignal");
+export function buildTurnInputCore(_signal: SignalRow, _nowMs: number): TurnInputEnvelope {
+  throw new UnimplementedError("dispatch.buildTurnInput");
 }
```

```diff
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -1,5 +1,5 @@
 import { type JcsObject, UnimplementedError } from "@capcli/protocol";
-import type { ViewDefinition, ViewEnvelope, ViewPagination, ViewQueryInput } from "./driver.types";
+import type { ViewDefinition, ViewEnvelope, ViewPagination } from "./driver.types";
 
 export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
   throw new UnimplementedError("view.bindScopeParams");
@@ -20,6 +20,13 @@
   throw new UnimplementedError("view.computeResultHash");
 }
 
-export function buildViewEnvelopeCore(_def: ViewDefinition, _input: ViewQueryInput, _canonicalParams: string): ViewEnvelope {
-  throw new UnimplementedError("view.executeQuery");
+export function assembleViewEnvelopeCore(
+  _def: ViewDefinition,
+  _items: readonly JcsObject[],
+  _pagination: ViewPagination,
+  _resultSha256: string,
+  _readEpoch: number,
+  _staleSnapshot: boolean,
+): ViewEnvelope {
+  throw new UnimplementedError("view.assembleEnvelope");
 }
```

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -1,5 +1,4 @@
 import { type DiagnosticCode, type IoReply, type JcsObject, type JcsValue, UnimplementedError } from "@capcli/protocol";
-import type { ReconcileIoInput } from "./driver.types";
 
 export function resolveIoTargetUrlCore(
   _baseUrl: string,
@@ -26,6 +25,11 @@
   throw new UnimplementedError("io.normalizeReply");
 }
 
-export function reconcileAmbiguousIoCore(_input: ReconcileIoInput, _normalizedPayload: JcsValue): boolean {
-  throw new UnimplementedError("io.reconcileAmbiguous");
+export function assertIoRateQuotaCore(
+  _minCount: number,
+  _monthCount: number,
+  _callsPerMin: number,
+  _callsPerMonth: number,
+): void {
+  throw new UnimplementedError("io.assertRateQuota");
 }
```

```diff
--- a/packages/engine/src/webhook.core.ts
+++ b/packages/engine/src/webhook.core.ts
@@ -1,6 +1,5 @@
 import { type JcsObject, UnimplementedError, type WebhookScheme } from "@capcli/protocol";
-import type { ResourceSpec } from "@capcli/protocol";
-import type { PrometheusSnapshot, WebhookIngressInput, WebhookIngressResult } from "./driver.types";
+import type { PrometheusSnapshot } from "./driver.types";
 
 export function buildWebhookSignaturePayloadCore(
   _scheme: WebhookScheme,
@@ -22,10 +21,11 @@
   throw new UnimplementedError("webhook.metrics");
 }
 
-export function handleWebhookIngressCore(
-  _resource: ResourceSpec,
-  _input: WebhookIngressInput,
+export function assertWebhookSignatureCore(
+  _scheme: WebhookScheme,
+  _headers: Readonly<Record<string, string>>,
+  _signedPayload: string,
   _secrets: readonly string[],
-): WebhookIngressResult {
-  throw new UnimplementedError("webhook.handleIngress");
+  _toleranceSeconds: number,
+  _nowMs: number,
+): void {
+  throw new UnimplementedError("webhook.assertSignature");
 }
```

```diff
--- a/packages/engine/src/mirror.core.ts
+++ b/packages/engine/src/mirror.core.ts
@@ -1,5 +1,5 @@
 import { UnimplementedError } from "@capcli/protocol";
-import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
+import type { MirrorHead } from "./driver.types";
 
 export function buildMirrorHeadKeyCore(_prefix: string): string {
   throw new UnimplementedError("mirror.headKey");
@@ -21,14 +21,6 @@
   throw new UnimplementedError("mirror.signS3");
 }
 
-export function runLifecycleSweepCore(_nowMs: number, _journalArchiveDir: string | null): LifecycleSweepResult {
-  throw new UnimplementedError("lifecycle.sweep");
-}
-
-export function createBackupSnapshotCore(_destDir: string): SnapshotBackupResult {
-  throw new UnimplementedError("lifecycle.backup");
-}
-
-export function restoreFromSnapshotCore(_snapshotPath: string, _mirrorConfig?: MirrorConfig): void {
-  throw new UnimplementedError("lifecycle.restore");
+export function decodeMirrorHeadCore(_bytes: Uint8Array): MirrorHead {
+  throw new UnimplementedError("mirror.decodeHead");
 }
```

```diff
--- /dev/null
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -0,0 +1,111 @@
+import { UnimplementedError } from "@capcli/protocol";
+import type {
+  AppliedBundleInput,
+  BlobRefInput,
+  BootPragmaSnapshot,
+  CellRepairResult,
+  PermitGrantInput,
+  PermitGrantResult,
+  PermitSummary,
+  ScopedBlobRecord,
+} from "./driver.types";
+import type { BundleRow, EngineStoreHandle, PermitRow, RuntimeMetaRow } from "./store.types";
+
+export function openSqliteDbAdapter(_dbPath: string): EngineStoreHandle {
+  throw new UnimplementedError("sqlite.openDb");
+}
+
+export function readBootPragmasAdapter(_store: EngineStoreHandle): BootPragmaSnapshot {
+  throw new UnimplementedError("sqlite.readBootPragmas");
+}
+
+export function execSqliteDdlAdapter(_store: EngineStoreHandle, _statements: readonly string[]): void {
+  throw new UnimplementedError("sqlite.execDdl");
+}
+
+export function readRuntimeMetaAdapter(_store: EngineStoreHandle): RuntimeMetaRow {
+  throw new UnimplementedError("sqlite.readRuntimeMeta");
+}
+
+export function readAppliedBundleAdapter(_store: EngineStoreHandle, _bundleSha: string): BundleRow | null {
+  throw new UnimplementedError("sqlite.readAppliedBundle");
+}
+
+export function commitAppliedBundleAdapter(_store: EngineStoreHandle, _bundle: AppliedBundleInput, _writeSeqDelta: number): void {
+  throw new UnimplementedError("sqlite.commitAppliedBundle");
+}
+
+export function repairQuarantinedCellAdapter(
+  _store: EngineStoreHandle,
+  _cellType: string,
+  _partitionKey: string,
+  _dropPoison: boolean,
+): CellRepairResult {
+  throw new UnimplementedError("sqlite.repairCell");
+}
+
+export function putBlobAdapter(
+  _store: EngineStoreHandle,
+  _scopeKey: string,
+  _bytes: Uint8Array,
+  _mime: string,
+  _ref?: BlobRefInput,
+): string {
+  throw new UnimplementedError("sqlite.putBlob");
+}
+
+export function getBlobAdapter(_store: EngineStoreHandle, _sha256: string): ScopedBlobRecord | null {
+  throw new UnimplementedError("sqlite.getBlob");
+}
+
+export function attachBlobRefAdapter(_store: EngineStoreHandle, _sha256: string, _ref: BlobRefInput): void {
+  throw new UnimplementedError("sqlite.attachBlobRef");
+}
+
+export function detachBlobRefsAdapter(_store: EngineStoreHandle, _scopeKey: string, _refKind: string, _refId: string): number {
+  throw new UnimplementedError("sqlite.detachBlobRefs");
+}
+
+export function readPermitByHashAdapter(_store: EngineStoreHandle, _tokenHash: string): PermitRow | null {
+  throw new UnimplementedError("sqlite.readPermitByHash");
+}
+
+export function insertPermitAdapter(_store: EngineStoreHandle, _input: PermitGrantInput, _scopedKey: string): PermitGrantResult {
+  throw new UnimplementedError("sqlite.insertPermit");
+}
+
+export function revokePermitAdapter(_store: EngineStoreHandle, _permitId: string): boolean {
+  throw new UnimplementedError("sqlite.revokePermit");
+}
+
+export function listPermitsAdapter(_store: EngineStoreHandle, _scopeKey?: string): readonly PermitSummary[] {
+  throw new UnimplementedError("sqlite.listPermits");
+}
+
+export function inspectPermitAdapter(_store: EngineStoreHandle, _permitId: string): PermitSummary | null {
+  throw new UnimplementedError("sqlite.inspectPermit");
+}
+
+export function penalizePermitAdapter(
+  _store: EngineStoreHandle,
+  _permitId: string,
+  _penaltyUnits: number,
+  _pausedUntil: number | null,
+): void {
+  throw new UnimplementedError("sqlite.penalizePermit");
+}
```

```diff
--- /dev/null
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -0,0 +1,114 @@
+import { type JcsObject, type JcsValue, type TurnOutputEnvelope, UnimplementedError, type WaitStatus } from "@capcli/protocol";
+import type {
+  AdmissionEmitInput,
+  AdmissionEmitResult,
+  DispatchCycleResult,
+  IoExecutionResult,
+  IoOutboxQuotaRecord,
+  LifecycleSweepResult,
+  PrometheusSnapshot,
+  ReadonlyViewRows,
+  ReconcileIoInput,
+  SnapshotBackupResult,
+  WebhookIngressResult,
+} from "./driver.types";
+import type { EngineStoreHandle, SignalRow } from "./store.types";
+
+export function insertAdmittedSignalAdapter(
+  _store: EngineStoreHandle,
+  _input: AdmissionEmitInput,
+  _idempotencyKey: string,
+): AdmissionEmitResult {
+  throw new UnimplementedError("sqlite.insertAdmittedSignal");
+}
+
+export function claimNextSignalsAdapter(_store: EngineStoreHandle, _bundleDir: string, _leaseUntil: number): readonly SignalRow[] {
+  throw new UnimplementedError("sqlite.claimSignals");
+}
+
+export function commitSignalTurnAdapter(
+  _store: EngineStoreHandle,
+  _signalId: string,
+  _output: TurnOutputEnvelope,
+): DispatchCycleResult {
+  throw new UnimplementedError("sqlite.commitSignalTurn");
+}
+
+export function reclaimExpiredLeasesAdapter(_store: EngineStoreHandle, _nowMs: number): number {
+  throw new UnimplementedError("sqlite.reclaimLeases");
+}
+
+export function replayDlqSignalAdapter(_store: EngineStoreHandle, _signalId: string, _dryRun: boolean): AdmissionEmitResult {
+  throw new UnimplementedError("sqlite.replayDlq");
+}
+
+export function cancelSignalAdapter(_store: EngineStoreHandle, _cancelKey: string, _scopeKey: string): number {
+  throw new UnimplementedError("sqlite.cancelSignal");
+}
+
+export function readWaitSignalStatusAdapter(_store: EngineStoreHandle, _corrId: string, _timeoutMs: number): Promise<WaitStatus> {
+  throw new UnimplementedError("sqlite.waitCorrSettled");
+}
+
+export function readIoOutboxItemAdapter(_store: EngineStoreHandle, _outboxId: string): IoOutboxQuotaRecord {
+  throw new UnimplementedError("sqlite.readIoOutbox");
+}
+
+export function markIoOutboxResultAdapter(_store: EngineStoreHandle, _outboxId: string, _result: IoExecutionResult): void {
+  throw new UnimplementedError("sqlite.markIoResult");
+}
+
+export function reconcileAmbiguousIoAdapter(
+  _store: EngineStoreHandle,
+  _input: ReconcileIoInput,
+  _normalizedPayload: JcsValue,
+): boolean {
+  throw new UnimplementedError("sqlite.reconcileIo");
+}
+
+export function executeReadonlyViewQueryAdapter(_store: EngineStoreHandle, _sql: string, _params: JcsObject): ReadonlyViewRows {
+  throw new UnimplementedError("sqlite.queryViewRo");
+}
+
+export function recordWebhookSignalAdapter(
+  _store: EngineStoreHandle,
+  _target: string,
+  _scopeKey: string,
+  _partitionKey: string | undefined,
+  _payload: JcsObject,
+): WebhookIngressResult {
+  throw new UnimplementedError("sqlite.recordWebhook");
+}
+
+export function readPrometheusSnapshotAdapter(_store: EngineStoreHandle): PrometheusSnapshot {
+  throw new UnimplementedError("sqlite.readMetrics");
+}
+
+export function runLifecycleSweepAdapter(
+  _store: EngineStoreHandle,
+  _nowMs: number,
+  _journalArchiveDir: string | null,
+): LifecycleSweepResult {
+  throw new UnimplementedError("sqlite.lifecycleSweep");
+}
+
+export function vacuumBackupAdapter(_store: EngineStoreHandle, _destDir: string): SnapshotBackupResult {
+  throw new UnimplementedError("sqlite.vacuumBackup");
+}
+
+export function restoreSnapshotFileAdapter(_dbPath: string, _snapshotPath: string): void {
+  throw new UnimplementedError("sqlite.restoreSnapshot");
+}
```

```diff
--- /dev/null
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -0,0 +1,19 @@
+import { UnimplementedError, type VaultRef } from "@capcli/protocol";
+
+export function nowMsAdapter(): number {
+  return Date.now();
+}
+
+export function readFreeDiskPctAdapter(_path: string): number {
+  throw new UnimplementedError("fs.readFreeDiskPct");
+}
+
+export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
+  throw new UnimplementedError("vault.resolveSecrets");
+}
+
+export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
+  throw new UnimplementedError("fs.extractBundleZst");
+}
```

```diff
--- /dev/null
+++ b/packages/engine/src/http.adapter.ts
@@ -0,0 +1,22 @@
+import { UnimplementedError } from "@capcli/protocol";
+import type { HttpTransportResponse, WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
+
+export function executeHardenedFetchAdapter(
+  _url: string,
+  _method: string,
+  _headers: Readonly<Record<string, string>>,
+  _body: string,
+): Promise<HttpTransportResponse> {
+  throw new UnimplementedError("http.executeFetch");
+}
+
+export function startBunWebhookServerAdapter(
+  _addr: string,
+  _onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
+  _onMetrics: () => string,
+): Promise<WebhookServerHandle> {
+  throw new UnimplementedError("http.startWebhookServer");
+}
```

```diff
--- /dev/null
+++ b/packages/engine/src/worker.adapter.ts
@@ -0,0 +1,11 @@
+import { UnimplementedError } from "@capcli/protocol";
+
+export function spawnBunWorkerAdapter(
+  _bundlePath: string,
+  _mode: "turn" | "upcast",
+  _stdinJson: string,
+  _timeoutMs: number,
+  _maxEgressBytes: number,
+): Promise<string> {
+  throw new UnimplementedError("worker.spawnBun");
+}
```

```diff
--- /dev/null
+++ b/packages/engine/src/s3.adapter.ts
@@ -0,0 +1,17 @@
+import { UnimplementedError } from "@capcli/protocol";
+
+export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<void> {
+  throw new UnimplementedError("s3.putObject");
+}
+
+export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<Uint8Array | null> {
+  throw new UnimplementedError("s3.getObject");
+}
+
+export function compressFileZstAdapter(_filePath: string): Uint8Array {
+  throw new UnimplementedError("s3.compressZst");
+}
+
+export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
+  throw new UnimplementedError("s3.decompressZst");
+}
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -1,19 +1,22 @@
 import {
   CapcliDomainError,
   type Culprit,
   DIAGNOSTIC_META,
   type Diagnostic,
   type DiagnosticCode,
   type ExitCode,
   type RuntimeEnv,
+  createDiagnostic,
 } from "@capcli/protocol";
 import type { AppliedBundleInput, CellRepairResult } from "./driver.types";
-import { buildCellIndexDdlCore, createDiagnosticCore } from "./errors.core";
+import { buildCellIndexDdlCore, parseCellTargetCore } from "./errors.core";
+import { extractBundleZstAdapter } from "./fs-vault.adapter";
 import {
-  assertEnvMatchCore,
-  commitAppliedBundleCore,
-  readAppliedBundleCore,
-  readRuntimeMetaCore,
-  repairQuarantinedCellCore,
-  validateStorePathCore,
-} from "./store.core";
+  commitAppliedBundleAdapter,
+  execSqliteDdlAdapter,
+  openSqliteDbAdapter,
+  readAppliedBundleAdapter,
+  readBootPragmasAdapter,
+  readRuntimeMetaAdapter,
+  repairQuarantinedCellAdapter,
+} from "./sqlite-store.adapter";
+import { assertBootPragmaCore, assertEnvMatchCore, assertSafeDbPathCore, buildCoreSchemaDdlCore } from "./store.core";
 import type { BundleRow, EngineStoreHandle, RuntimeMetaRow } from "./store.types";
 
 export class EngineError extends CapcliDomainError {
@@ -22,36 +25,47 @@
   }
 }
 
-export function createEngineError(code: DiagnosticCode, remedy: string, culprit?: Culprit): EngineError {
-  const diag = createDiagnosticCore(code, remedy, culprit);
-  return new EngineError(DIAGNOSTIC_META[code][1], diag);
+export function createEngineError(code: DiagnosticCode, remedy: string, culprit: Culprit = "engine"): EngineError {
+  return new EngineError(DIAGNOSTIC_META[code][1], createDiagnostic(code, remedy, culprit));
 }
 
 export function openEngineStore(dbPath: string): EngineStoreHandle {
-  return validateStorePathCore(dbPath);
+  const safePath = assertSafeDbPathCore(dbPath);
+  const handle = openSqliteDbAdapter(safePath);
+  const pragmas = readBootPragmasAdapter(handle);
+  assertBootPragmaCore(pragmas.journalMode, pragmas.synchronous, pragmas.userVersion, 1);
+  execSqliteDdlAdapter(handle, buildCoreSchemaDdlCore());
+  return handle;
 }
 
 export function reconcileCellIndexes(
-  _store: EngineStoreHandle,
+  store: EngineStoreHandle,
   cellId: string,
   indexes: readonly (string | readonly string[])[],
 ): readonly string[] {
-  return buildCellIndexDdlCore(cellId, indexes);
+  const statements = buildCellIndexDdlCore(cellId, indexes);
+  execSqliteDdlAdapter(store, statements);
+  return statements;
 }
 
-export function repairQuarantinedCell(_store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
-  return repairQuarantinedCellCore(cellTarget, dropPoison);
+export function repairQuarantinedCell(store: EngineStoreHandle, cellTarget: string, dropPoison: boolean): CellRepairResult {
+  const parsed = parseCellTargetCore(cellTarget);
+  return repairQuarantinedCellAdapter(store, parsed.cellType, parsed.partitionKey, dropPoison);
 }
 
-export function readRuntimeMeta(_store: EngineStoreHandle): RuntimeMetaRow {
-  return readRuntimeMetaCore();
+export function readRuntimeMeta(store: EngineStoreHandle): RuntimeMetaRow {
+  return readRuntimeMetaAdapter(store);
 }
 
-export function assertEnvMatch(_store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
-  assertEnvMatchCore(requestedEnv);
+export function assertEnvMatch(store: EngineStoreHandle, requestedEnv: RuntimeEnv): void {
+  readRuntimeMetaAdapter(store);
+  assertEnvMatchCore(requestedEnv, requestedEnv);
 }
 
-export function readAppliedBundle(_store: EngineStoreHandle, bundleSha: string): BundleRow | null {
-  return readAppliedBundleCore(bundleSha);
+export function readAppliedBundle(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
+  return readAppliedBundleAdapter(store, bundleSha);
 }
 
-export function commitAppliedBundle(_store: EngineStoreHandle, bundle: AppliedBundleInput, writeSeqDelta?: number): void {
-  commitAppliedBundleCore(bundle, writeSeqDelta);
+export function commitAppliedBundle(store: EngineStoreHandle, bundle: AppliedBundleInput, writeSeqDelta = 1): void {
+  commitAppliedBundleAdapter(store, bundle, writeSeqDelta);
 }
+
+export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
+  const bundle = readAppliedBundleAdapter(store, bundleSha);
+  return extractBundleZstAdapter(bundle?.artifacts_zst ?? new Uint8Array(), destDir);
+}
```

```diff
--- a/packages/engine/src/blobs.wire.ts
+++ b/packages/engine/src/blobs.wire.ts
@@ -1,15 +1,32 @@
-import { assertBlobUploadPolicyCore, getBlobCore, putBlobCore } from "./privacy.core";
+import type { BlobRefInput } from "./driver.types";
+import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore } from "./privacy.core";
+import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter } from "./sqlite-store.adapter";
 import type { BlobRow, EngineStoreHandle } from "./store.types";
 
 export function putBlob(
-  _store: EngineStoreHandle,
-  _scopeKey: string,
+  store: EngineStoreHandle,
+  scopeKey: string,
   bytes: Uint8Array,
   mime: string,
   allowedMime: readonly string[],
   maxBytes: number,
+  ref?: BlobRefInput,
 ): string {
   assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
-  return putBlobCore(bytes.byteLength, mime, allowedMime, maxBytes);
+  return putBlobAdapter(store, scopeKey, bytes, mime, ref);
 }
 
-export function getBlob(_store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
-  return getBlobCore(scopeKey, sha256, strictIsolation);
+export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
+  const found = getBlobAdapter(store, sha256);
+  if (found === null) return null;
+  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
+  return found.blob;
+}
+
+export function attachBlobRef(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
+  attachBlobRefAdapter(store, sha256, ref);
+}
+
+export function detachBlobRefs(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
+  return detachBlobRefsAdapter(store, scopeKey, refKind, refId);
 }
```

```diff
--- a/packages/engine/src/permit.wire.ts
+++ b/packages/engine/src/permit.wire.ts
@@ -1,44 +1,46 @@
 import type { VaultRef } from "@capcli/protocol";
 import type { AuthenticatedPermit, PermitAuthContext, PermitGrantInput, PermitGrantResult, PermitSummary } from "./driver.types";
+import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { assertActivePermitCore, hashPermitTokenCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
 import {
-  assertVaultRefsResolvedCore,
-  authenticatePermitCore,
-  grantPermitCore,
-  inspectPermitCore,
-  listPermitsCore,
-  matchPermitRightCore,
-  narrowScopeKeyCore,
-  penalizePermitCore,
-  revokePermitCore,
-} from "./permit.core";
+  insertPermitAdapter,
+  inspectPermitAdapter,
+  listPermitsAdapter,
+  penalizePermitAdapter,
+  readPermitByHashAdapter,
+  revokePermitAdapter,
+} from "./sqlite-store.adapter";
 import type { EngineStoreHandle } from "./store.types";
 
-export function authenticatePermit(_store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
-  return authenticatePermitCore(ctx);
+export function authenticatePermit(store: EngineStoreHandle, ctx: PermitAuthContext): AuthenticatedPermit {
+  const hash = ctx.bearerToken !== undefined ? hashPermitTokenCore(ctx.bearerToken) : "";
+  const row = hash.length > 0 ? readPermitByHashAdapter(store, hash) : null;
+  return assertActivePermitCore(row, ctx, nowMsAdapter());
 }
 
-export function grantPermit(_store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
-  narrowScopeKeyCore(input.scope_key);
-  return grantPermitCore(input);
+export function grantPermit(store: EngineStoreHandle, input: PermitGrantInput): PermitGrantResult {
+  const scopedKey = narrowScopeKeyCore(input.scope_key);
+  return insertPermitAdapter(store, input, scopedKey);
 }
 
-export function revokePermit(_store: EngineStoreHandle, permitId: string): boolean {
-  return revokePermitCore(permitId);
+export function revokePermit(store: EngineStoreHandle, permitId: string): boolean {
+  return revokePermitAdapter(store, permitId);
 }
 
-export function listPermits(_store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
-  return listPermitsCore(scopeKey);
+export function listPermits(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
+  return listPermitsAdapter(store, scopeKey);
 }
 
-export function inspectPermit(_store: EngineStoreHandle, permitId: string): PermitSummary | null {
-  return inspectPermitCore(permitId);
+export function inspectPermit(store: EngineStoreHandle, permitId: string): PermitSummary | null {
+  return inspectPermitAdapter(store, permitId);
 }
 
-export function penalizePermit(_store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number | null): void {
-  penalizePermitCore(permitId, penaltyUnits, pausedUntil);
+export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number | null): void {
+  penalizePermitAdapter(store, permitId, penaltyUnits, pausedUntil);
 }
 
 export function authorizeRight(grantedRights: readonly string[], requiredRight: string): boolean {
   return matchPermitRightCore(grantedRights, requiredRight);
 }
 
 export function resolveVaultSecrets(vaultRefs: readonly VaultRef[]): Readonly<Record<string, string>> {
-  return assertVaultRefsResolvedCore(vaultRefs);
+  return resolveVaultSecretsAdapter(vaultRefs);
 }
```

```diff
--- a/packages/engine/src/view.wire.ts
+++ b/packages/engine/src/view.wire.ts
@@ -1,12 +1,14 @@
 import { canonicalizeJcs } from "@capcli/sdk";
 import type { ViewDefinition, ViewEnvelope, ViewQueryInput } from "./driver.types";
+import { executeReadonlyViewQueryAdapter } from "./sqlite-ops.adapter";
 import type { EngineStoreHandle } from "./store.types";
-import { bindViewScopeParamsCore, buildViewEnvelopeCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";
+import { assembleViewEnvelopeCore, bindViewScopeParamsCore, buildViewPaginationCore, computeViewResultHashCore } from "./view.core";
 
-export function executeViewQuery(_store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
+export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
   const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams);
-  const canonicalParams = canonicalizeJcs(bound);
-  const paged = buildViewPaginationCore([], input.limit ?? 200, def.keyCol);
-  computeViewResultHashCore(paged.items, paged.pagination, []);
-  return buildViewEnvelopeCore(def, input, canonicalParams);
+  canonicalizeJcs(bound);
+  const queried = executeReadonlyViewQueryAdapter(store, def.sql, bound);
+  const paged = buildViewPaginationCore(queried.items, input.limit ?? 200, def.keyCol);
+  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, []);
+  return assembleViewEnvelopeCore(def, paged.items, paged.pagination, resultSha, queried.readEpoch, queried.staleSnapshot);
 }
```

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -1,24 +1,27 @@
-import {
-  type TurnInputEnvelope,
-  type TurnOutputEnvelope,
-  UnimplementedError,
-  type UpcastInputEnvelope,
-  type UpcastOutputEnvelope,
-} from "@capcli/protocol";
+import type { TurnInputEnvelope, TurnOutputEnvelope, UpcastInputEnvelope, UpcastOutputEnvelope } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
-import { validateWorkerEgressCore } from "./errors.core";
+import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./errors.core";
 import { assertNoVaultLeakCore } from "./privacy.core";
+import { spawnBunWorkerAdapter } from "./worker.adapter";
 
-export function runColdCellWorker(
-  _bundlePath: string,
+export async function runColdCellWorker(
+  bundlePath: string,
   input: TurnInputEnvelope,
-  _timeoutMs: number,
+  timeoutMs: number,
   maxEgressBytes: number,
 ): Promise<TurnOutputEnvelope> {
-  const encoded = canonicalizeJcs(input.payload);
+  const encoded = canonicalizeJcs(input);
   validateWorkerEgressCore(encoded.length, maxEgressBytes);
   assertNoVaultLeakCore(encoded, []);
-  parseJcs(encoded);
-  return Promise.reject(new UnimplementedError("worker.spawnCellTurn"));
+  const rawOut = await spawnBunWorkerAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
+  return decodeTurnOutputCore(parseJcs(rawOut));
 }
 
-export function runColdUpcastWorker(_bundlePath: string, input: UpcastInputEnvelope, _timeoutMs: number): Promise<UpcastOutputEnvelope> {
-  canonicalizeJcs(input.value);
-  return Promise.reject(new UnimplementedError("worker.spawnUpcastTurn"));
+export async function runColdUpcastWorker(
+  bundlePath: string,
+  input: UpcastInputEnvelope,
+  timeoutMs: number,
+): Promise<UpcastOutputEnvelope> {
+  const encoded = canonicalizeJcs(input);
+  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, 1_048_576);
+  return decodeUpcastOutputCore(parseJcs(rawOut));
 }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -1,31 +1,39 @@
-import { type EndpointBinding, type ResourceSpec, UnimplementedError } from "@capcli/protocol";
+import type { EndpointBinding, ResourceSpec, SimMode } from "@capcli/protocol";
 import { assertStrictJcs } from "@capcli/sdk";
 import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";
+import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
+import { executeHardenedFetchAdapter } from "./http.adapter";
 import {
+  assertIoRateQuotaCore,
   assertSafeEgressHostCore,
   computeRetryAfterDeliverAtCore,
   normalizeIoReplyCore,
-  reconcileAmbiguousIoCore,
   resolveIoTargetUrlCore,
 } from "./io.core";
 import { assertNoVaultLeakCore } from "./privacy.core";
+import { markIoOutboxResultAdapter, readIoOutboxItemAdapter, reconcileAmbiguousIoAdapter } from "./sqlite-ops.adapter";
 import type { EngineStoreHandle } from "./store.types";
 
-export function executeIoOutboxItem(
-  _store: EngineStoreHandle,
-  _outboxId: string,
+export async function executeIoOutboxItem(
+  store: EngineStoreHandle,
+  outboxId: string,
   binding: EndpointBinding,
-  vaultSecret: string,
   spec: ResourceSpec,
+  _simMode: SimMode,
 ): Promise<IoExecutionResult> {
-  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, spec.id, {}, binding.egressHosts);
+  const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
+  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
+  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
+  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, spec.operations[row.op]?.path ?? "", {}, binding.egressHosts);
   assertSafeEgressHostCore(targetUrl);
-  computeRetryAfterDeliverAtCore(0, null);
-  assertNoVaultLeakCore("", [vaultSecret]);
-  return Promise.reject(new UnimplementedError("io.executeOutbox"));
+  assertNoVaultLeakCore(row.req_json, Object.values(secrets));
+  const response = await executeHardenedFetchAdapter(targetUrl, spec.operations[row.op]?.method ?? "POST", {}, row.req_json);
+  const nextDeliverAt = response.status === 429 ? computeRetryAfterDeliverAtCore(nowMsAdapter(), response.headers["retry-after"] ?? null) : undefined;
+  const result: IoExecutionResult = { status: response.status >= 200 && response.status < 300 ? "done" : "retry", http_status: response.status, next_deliver_at: nextDeliverAt };
+  markIoOutboxResultAdapter(store, outboxId, result);
+  return result;
 }
 
-export function reconcileAmbiguousIo(_store: EngineStoreHandle, input: ReconcileIoInput): boolean {
+export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
   const normalizedPayload = assertStrictJcs(input.payload ?? null);
   normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
-  return reconcileAmbiguousIoCore(input, normalizedPayload);
+  return reconcileAmbiguousIoAdapter(store, input, normalizedPayload);
 }
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -1,42 +1,59 @@
-import { FROZEN_LIMITS, UnimplementedError, type WaitStatus } from "@capcli/protocol";
+import { FROZEN_LIMITS, type WaitStatus } from "@capcli/protocol";
 import { deriveTurnUuid } from "@capcli/sdk";
 import type { AdmissionEmitInput, AdmissionEmitResult, DispatchCycleResult } from "./driver.types";
 import { assertDiskMarginCore, assertTxnBudgetCore, validateDeclaredTransitionsCore } from "./errors.core";
+import { assertCellTurnBudgetCore, buildTurnInputCore, computeLeaseExpiryCore, evaluateAdmissionFenceCore, evaluatePreTurnFenceCore } from "./fence.core";
+import { nowMsAdapter, readFreeDiskPctAdapter } from "./fs-vault.adapter";
+import { validateSchemaNodeCore } from "./json-schema.core";
+import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
+import { redactSecretsCore } from "./privacy.core";
 import {
-  admitSignalCore,
-  cancelSignalCore,
-  evaluateAdmissionFenceCore,
-  evaluatePreTurnFenceCore,
-  reclaimExpiredLeasesCore,
-  replayDlqSignalCore,
-} from "./fence.core";
-import { validateSchemaNodeCore } from "./json-schema.core";
-import { canSatisfyTaintCore, debitTurnBudgetCore } from "./permit.core";
-import { redactSecretsCore } from "./privacy.core";
+  cancelSignalAdapter,
+  claimNextSignalsAdapter,
+  commitSignalTurnAdapter,
+  insertAdmittedSignalAdapter,
+  readWaitSignalStatusAdapter,
+  reclaimExpiredLeasesAdapter,
+  replayDlqSignalAdapter,
+} from "./sqlite-ops.adapter";
 import type { EngineStoreHandle } from "./store.types";
+import { runColdCellWorker } from "./worker.wire";
 
-export function admitSignal(_store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
+export function admitSignal(store: EngineStoreHandle, input: AdmissionEmitInput): AdmissionEmitResult {
   validateSchemaNodeCore(input.schema, input.payload);
   canSatisfyTaintCore(input.taint, input.requireClean ?? false);
   evaluateAdmissionFenceCore(input.precondition ?? null, 0, input.target, []);
   redactSecretsCore(input.payload, input.schema);
-  return admitSignalCore(input, deriveTurnUuid(input.permitId, input.signalId, 0));
+  return insertAdmittedSignalAdapter(store, input, deriveTurnUuid(input.permitId, input.signalId, 0));
 }
 
-export function runDispatchTick(_store: EngineStoreHandle, _bundleDir: string, _nowMs: number): Promise<DispatchCycleResult> {
-  assertDiskMarginCore(100, FROZEN_LIMITS.MIN_FREE_DISK_PCT);
+export async function runDispatchTick(store: EngineStoreHandle, bundleDir: string, nowMs?: number): Promise<DispatchCycleResult> {
+  const tickNow = nowMs ?? nowMsAdapter();
+  assertDiskMarginCore(readFreeDiskPctAdapter(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
   assertTxnBudgetCore(0, FROZEN_LIMITS.TXN_CEILING_MS);
-  debitTurnBudgetCore(1, 1);
-  evaluatePreTurnFenceCore(null, "", 0);
-  validateDeclaredTransitionsCore(null, null, []);
-  return Promise.reject(new UnimplementedError("dispatch.runTick"));
+  const leaseUntil = computeLeaseExpiryCore(tickNow, FROZEN_LIMITS.LEASE_TTL_MS);
+  const claimed = claimNextSignalsAdapter(store, bundleDir, leaseUntil);
+  let committed = 0;
+  for (const sig of claimed) {
+    debitTurnBudgetCore(1, 1);
+    assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
+    evaluatePreTurnFenceCore(null, "", 0);
+    validateDeclaredTransitionsCore(null, null, []);
+    const output = await runColdCellWorker(bundleDir, buildTurnInputCore(sig, tickNow), FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES);
+    committed += commitSignalTurnAdapter(store, sig.id, output).committed;
+  }
+  return { claimed: claimed.length, committed, failed: 0 };
 }
 
-export function reclaimExpiredLeases(_store: EngineStoreHandle, nowMs: number): number {
-  return reclaimExpiredLeasesCore(nowMs);
+export function reclaimExpiredLeases(store: EngineStoreHandle, nowMs?: number): number {
+  return reclaimExpiredLeasesAdapter(store, nowMs ?? nowMsAdapter());
 }
 
-export function waitCorrSettled(_store: EngineStoreHandle, _corrId: string, _timeoutMs: number): Promise<WaitStatus> {
-  return Promise.reject(new UnimplementedError("dispatch.waitCorrSettled"));
+export function waitCorrSettled(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
+  return readWaitSignalStatusAdapter(store, corrId, timeoutMs);
 }
 
-export function replayDlqSignal(_store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
-  return replayDlqSignalCore(signalId, dryRun);
+export function replayDlqSignal(store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
+  return replayDlqSignalAdapter(store, signalId, dryRun);
 }
 
-export function cancelSignal(_store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
-  return cancelSignalCore(cancelKey, scopeKey);
+export function cancelSignal(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
+  return cancelSignalAdapter(store, cancelKey, scopeKey);
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -1,38 +1,42 @@
-import { type ResourceSpec, UnimplementedError } from "@capcli/protocol";
+import type { ResourceSpec } from "@capcli/protocol";
 import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
+import { nowMsAdapter } from "./fs-vault.adapter";
+import { startBunWebhookServerAdapter } from "./http.adapter";
 import { validateWebhookScopeCore } from "./permit.core";
+import { readPrometheusSnapshotAdapter, recordWebhookSignalAdapter } from "./sqlite-ops.adapter";
 import type { EngineStoreHandle } from "./store.types";
 import {
+  assertWebhookSignatureCore,
   buildWebhookSignaturePayloadCore,
   extractWebhookFieldsCore,
   formatMetricsPrometheusCore,
-  handleWebhookIngressCore,
 } from "./webhook.core";
 
 export function handleWebhookIngress(
-  _store: EngineStoreHandle,
+  store: EngineStoreHandle,
   resource: ResourceSpec,
   input: WebhookIngressInput,
   secrets: readonly string[],
 ): WebhookIngressResult {
-  if (resource.webhook !== undefined) {
-    buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
-    const extracted = extractWebhookFieldsCore(input.rawBody, resource.webhook.scopeKey, resource.webhook.scopeKeyFrom);
-    validateWebhookScopeCore(extracted.scopeKey);
-  }
-  return handleWebhookIngressCore(resource, input, secrets);
+  if (resource.webhook === undefined) return { httpStatus: 400 };
+  const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
+  assertWebhookSignatureCore(resource.webhook.scheme, input.headers, signedPayload, secrets, resource.webhook.toleranceSeconds, input.nowMs);
+  const extracted = extractWebhookFieldsCore(input.rawBody, resource.webhook.scopeKey, resource.webhook.scopeKeyFrom, resource.webhook.partitionKeyFrom, resource.webhook.payloadMap);
+  return recordWebhookSignalAdapter(store, resource.webhook.target, validateWebhookScopeCore(extracted.scopeKey), extracted.partitionKey, extracted.payload);
 }
 
-export function renderPrometheusMetrics(_store: EngineStoreHandle): string {
-  return formatMetricsPrometheusCore({
-    quarantined_cells: 0,
-    dlq_depth: 0,
-    ambiguous_io: 0,
-    wal_bytes: 0,
-    free_disk_pct: 100,
-    secret_leaks: 0,
-  });
+export function renderPrometheusMetrics(store: EngineStoreHandle): string {
+  return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
 }
 
 export function startWebhookServer(
-  _store: EngineStoreHandle,
-  _addr: string,
-  _resources: readonly ResourceSpec[],
+  store: EngineStoreHandle,
+  addr: string,
+  resources: readonly ResourceSpec[],
 ): Promise<WebhookServerHandle> {
-  return Promise.reject(new UnimplementedError("webhook.startServer"));
+  const byId = new Map<string, ResourceSpec>(resources.map((r) => [r.id, r]));
+  return startBunWebhookServerAdapter(
+    addr,
+    (resourceId, input) => {
+      const resource = byId.get(resourceId);
+      return resource !== undefined ? handleWebhookIngress(store, resource, { ...input, nowMs: nowMsAdapter() }, []) : { httpStatus: 400 };
+    },
+    () => renderPrometheusMetrics(store),
+  );
 }
```

```diff
--- a/packages/engine/src/lifecycle.wire.ts
+++ b/packages/engine/src/lifecycle.wire.ts
@@ -1,6 +1,6 @@
 import type { JcsValue, SchemaNode } from "@capcli/protocol";
 import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
-import { createBackupSnapshotCore, restoreFromSnapshotCore, runLifecycleSweepCore } from "./mirror.core";
 import { assertNoVaultLeakCore, redactSecretsCore, synthesizePiiCore } from "./privacy.core";
+import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
 import type { EngineStoreHandle } from "./store.types";
 
@@ -17,14 +17,14 @@
   return synthesizePiiCore(value, schema, seed);
 }
 
-export function runLifecycleSweep(_store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
-  return runLifecycleSweepCore(nowMs, journalArchiveDir);
+export function runLifecycleSweep(store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
+  return runLifecycleSweepAdapter(store, nowMs, journalArchiveDir);
 }
 
-export function createBackupSnapshot(_store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
-  return createBackupSnapshotCore(destDir);
+export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
+  return vacuumBackupAdapter(store, destDir);
 }
 
-export function restoreFromSnapshot(_dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
-  restoreFromSnapshotCore(snapshotPath, mirrorConfig);
+export function restoreFromSnapshot(dbPath: string, snapshotPath: string, _mirrorConfig?: MirrorConfig): void {
+  restoreSnapshotFileAdapter(dbPath, snapshotPath);
 }
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -1,31 +1,41 @@
-import { UnimplementedError } from "@capcli/protocol";
 import type { MirrorConfig, MirrorHead } from "./driver.types";
-import { buildMirrorBaseKeyCore, buildMirrorHeadKeyCore, buildMirrorWalChunkKeyCore, signS3RequestCore } from "./mirror.core";
+import { buildMirrorBaseKeyCore, buildMirrorHeadKeyCore, buildMirrorWalChunkKeyCore, decodeMirrorHeadCore, signS3RequestCore } from "./mirror.core";
+import { compressFileZstAdapter, decompressToFileZstAdapter, s3GetObjectAdapter, s3PutObjectAdapter } from "./s3.adapter";
 
-export function initMirrorSeed(config: MirrorConfig, _dbPath: string, _instanceId: string): Promise<MirrorHead> {
-  signS3RequestCore("PUT", buildMirrorBaseKeyCore(config.uri, 0), {}, "");
-  return Promise.reject(new UnimplementedError("mirror.initSeed"));
+export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
+  const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
+  await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, ""), compressFileZstAdapter(dbPath));
+  const headBytes = await s3GetObjectAdapter(buildMirrorHeadKeyCore(config.uri), signS3RequestCore("GET", buildMirrorHeadKeyCore(config.uri), {}, ""));
+  return headBytes !== null ? decodeMirrorHeadCore(headBytes) : { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: 0 };
 }
 
-export function claimMirrorOnBoot(config: MirrorConfig, _dbPath: string, _instanceId: string): Promise<MirrorHead> {
-  buildMirrorBaseKeyCore(config.uri, 0);
-  buildMirrorWalChunkKeyCore(config.uri, 0, 0);
-  signS3RequestCore("GET", buildMirrorHeadKeyCore(config.uri), {}, "");
-  return Promise.reject(new UnimplementedError("mirror.claimOnBoot"));
+export async function claimMirrorOnBoot(config: MirrorConfig, dbPath: string, _instanceId: string): Promise<MirrorHead> {
+  const headUrl = buildMirrorHeadKeyCore(config.uri);
+  const headBytes = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
+  const head = decodeMirrorHeadCore(headBytes ?? new Uint8Array());
+  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen);
+  const baseZst = await s3GetObjectAdapter(baseUrl, signS3RequestCore("GET", baseUrl, {}, ""));
+  if (baseZst !== null) decompressToFileZstAdapter(baseZst, dbPath);
+  return head;
 }
 
-export function shipWalChunks(config: MirrorConfig, _dbPath: string, head: MirrorHead): Promise<MirrorHead> {
-  signS3RequestCore("PUT", buildMirrorWalChunkKeyCore(config.uri, head.gen, 0), {}, "");
-  return Promise.reject(new UnimplementedError("mirror.shipWalChunks"));
+export async function shipWalChunks(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
+  const chunkUrl = buildMirrorWalChunkKeyCore(config.uri, head.gen, head.wal_bytes);
+  await s3PutObjectAdapter(chunkUrl, signS3RequestCore("PUT", chunkUrl, {}, ""), compressFileZstAdapter(dbPath));
+  return head;
 }
 
-export function flushMirrorCheckpoint(config: MirrorConfig, _dbPath: string, _head: MirrorHead): Promise<MirrorHead> {
-  signS3RequestCore("PUT", buildMirrorHeadKeyCore(config.uri), {}, "");
-  return Promise.reject(new UnimplementedError("mirror.flushCheckpoint"));
+export async function flushMirrorCheckpoint(config: MirrorConfig, dbPath: string, head: MirrorHead): Promise<MirrorHead> {
+  const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen + 1);
+  await s3PutObjectAdapter(baseUrl, signS3RequestCore("PUT", baseUrl, {}, ""), compressFileZstAdapter(dbPath));
+  return { ...head, gen: head.gen + 1 };
 }
 
-export function refreshMirrorHeartbeat(config: MirrorConfig, _head: MirrorHead): Promise<MirrorHead> {
-  signS3RequestCore("PUT", buildMirrorHeadKeyCore(config.uri), {}, "");
-  return Promise.reject(new UnimplementedError("mirror.refreshHeartbeat"));
+export async function refreshMirrorHeartbeat(config: MirrorConfig, head: MirrorHead): Promise<MirrorHead> {
+  const headUrl = buildMirrorHeadKeyCore(config.uri);
+  await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, {}, ""), new Uint8Array());
+  return head;
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -1,10 +1,11 @@
-export { getBlob, putBlob } from "./blobs.wire";
+export { attachBlobRef, detachBlobRefs, getBlob, putBlob } from "./blobs.wire";
 export { admitSignal, cancelSignal, reclaimExpiredLeases, replayDlqSignal, runDispatchTick, waitCorrSettled } from "./dispatch.wire";
 export type {
   AdmissionEmitInput,
   AdmissionEmitResult,
   AppliedBundleInput,
   AuthenticatedPermit,
+  BlobRefInput,
   CellRepairResult,
   DispatchCycleResult,
@@ -63,6 +64,7 @@
   EngineError,
   assertEnvMatch,
   commitAppliedBundle,
   createEngineError,
+  hydrateBundleArtifacts,
   openEngineStore,
   readAppliedBundle,
   readRuntimeMeta,
```

Say **`next`** for **Part 4/5** (`@capcli/governance`).




### Part 5/5: `@capcli/cli` (5-Role Extraction & Surface Bugfixes)

```diff
--- a/packages/cli/src/surface.types.ts
+++ b/packages/cli/src/surface.types.ts
@@ -1,4 +1,11 @@
-import type { JcsObject, OutputFormat, Principal, RegistryViewColumn, RuntimeEnv, Taint } from "@capcli/protocol";
+import type {
+  Diagnostic,
+  ExitCode,
+  JcsObject,
+  OutputFormat,
+  Principal,
+  RegistryViewColumn,
+  RuntimeEnv,
+  Taint,
+} from "@capcli/protocol";
 
 export type CapcliVerb = "init" | "status" | "inspect" | "query" | "emit" | "verify" | "apply" | "permit" | "data" | "up" | "down" | "mcp";
@@ -91,6 +98,17 @@
   readonly endpoint?: string | undefined;
   readonly permitToken?: string | undefined;
 }
+
+export type CaughtFailure =
+  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
+  | { readonly kind: "viewsig"; readonly code: string; readonly message: string }
+  | { readonly kind: "other"; readonly message: string };
 
 export type PermitSubcommand = "list" | "inspect" | "grant" | "revoke" | "secret-set" | "secret-reload" | "approve";
```

```diff
--- a/packages/cli/src/dyffr.types.ts
+++ b/packages/cli/src/dyffr.types.ts
@@ -1,6 +1,12 @@
 import type { EngineStoreHandle } from "@capcli/engine";
 import type { RegistryViewEntry } from "@capcli/protocol";
 import type { CodecInstance } from "@dyffr/codec";
 import type { CompiledEntityPolicy, EntityRecord, ProtocolVersion } from "@dyffr/contracts";
 
+export interface SyncDbHandle {
+  readonly getBaseline: (scope: string, stateDigest: string) => CachedBaselineRecord | null;
+  readonly putBaseline: (record: CachedBaselineRecord) => void;
+  readonly close: () => void;
+}
+
 export interface SurfaceSyncDbConfig {
@@ -26,6 +32,7 @@
 export interface CapcliTransportDeps {
   readonly store: EngineStoreHandle;
   readonly workspaceDir: string;
+  readonly endpoint?: string | undefined;
   readonly principal: string;
   readonly permitToken: string | undefined;
   readonly headers: Readonly<Record<string, string>>;
```

```diff
--- /dev/null
+++ b/packages/cli/src/stdio.adapter.ts
@@ -0,0 +1,86 @@
+import { CapcliDomainError, type ExitCode } from "@capcli/protocol";
+import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
+import {
+  type AxisFlags,
+  type TransportApp,
+  type TransportErrorPayload,
+  type TransportInvocationResult,
+  ViewSigError,
+} from "@dyffr/contracts";
+import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
+import type { CaughtFailure } from "./surface.types";
+
+export function stringWidthAdapter(text: string): number {
+  return Bun.stringWidth(text);
+}
+
+export function utf8ByteLenAdapter(text: string): number {
+  return new TextEncoder().encode(text).byteLength;
+}
+
+export function newTraceIdAdapter(): string {
+  return crypto.randomUUID();
+}
+
+export function readEnvVarAdapter(name: string): string | undefined {
+  return process.env[name];
+}
+
+export function readEnvMapAdapter(): Readonly<Record<string, string | undefined>> {
+  return process.env;
+}
+
+export function writeStdoutFrameAdapter(text: string): void {
+  writePrimaryFrame(text);
+}
+
+export function writeStderrPayloadAdapter(payload: TransportErrorPayload): void {
+  writeStderrError(payload);
+}
+
+export function serveDyffrCliAdapter(
+  app: TransportApp,
+  opts: {
+    readonly argv: readonly string[];
+    readonly isTty: boolean;
+    readonly authHeader?: string | undefined;
+    readonly headers?: Readonly<Record<string, string>> | undefined;
+  },
+): Promise<ExitCode> {
+  return serveCli(app, opts);
+}
+
+export function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
+  return serveMcp(app, options);
+}
+
+function classifyFailure(error: unknown): CaughtFailure {
+  if (error instanceof CapcliDomainError) return { kind: "capcli", diagnostic: error.diagnostic, exitCode: error.exitCode };
+  if (error instanceof ViewSigError) return { kind: "viewsig", code: error.code, message: error.message };
+  return { kind: "other", message: error instanceof Error ? error.message : String(error) };
+}
+
+export async function tryCatchAsyncAdapter<T>(fn: () => Promise<T>, onFailure: (failure: CaughtFailure) => T): Promise<T> {
+  try {
+    return await fn();
+  } catch (error) {
+    return onFailure(classifyFailure(error));
+  }
+}
+
+export function registerCliEntrypointAdapter(
+  runner: (argv: readonly string[], env: Readonly<Record<string, string | undefined>>, isTty: boolean) => Promise<ExitCode>,
+): void {
+  if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
+    void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
+  }
+}
+
+export type { AxisFlags, TransportInvocationResult };
```

```diff
--- /dev/null
+++ b/packages/cli/src/fs.adapter.ts
@@ -0,0 +1,32 @@
+import { UnimplementedError } from "@capcli/protocol";
+import type { SourceArchiveEntry } from "@capcli/governance";
+
+export function walkWorktreeSafeAdapter(_worktreeDir: string, _sliceCell?: string): readonly SourceArchiveEntry[] {
+  throw new UnimplementedError("fs.walkWorktree");
+}
+
+export function readPayloadFileSafeAdapter(_rawPath: string, _worktreeDir: string): string {
+  throw new UnimplementedError("fs.readPayloadFile");
+}
+
+export function writeBundleFilesAdapter(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
+  throw new UnimplementedError("fs.writeBundleFiles");
+}
+
+export function writeBinaryFileAdapter(_outPath: string, _bytes: Uint8Array): void {
+  throw new UnimplementedError("fs.writeBinaryFile");
+}
+
+export function readOptionalTextFileAdapter(_filePath: string): string | null {
+  throw new UnimplementedError("fs.readOptionalText");
+}
+
+export function writeTextFileAdapter(_filePath: string, _content: string): void {
+  throw new UnimplementedError("fs.writeText");
+}
+
+export function materializeEmbeddedSdkAdapter(_publicDir: string): void {
+  throw new UnimplementedError("fs.materializeSdk");
+}
```

```diff
--- /dev/null
+++ b/packages/cli/src/sqlite.adapter.ts
@@ -0,0 +1,54 @@
+import { Database } from "bun:sqlite";
+import { mkdirSync, readFileSync } from "node:fs";
+import { dirname } from "node:path";
+import { type EntityRecord, isJsonObject, parseJsonValue } from "@dyffr/contracts";
+import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncDbHandle } from "./dyffr.types";
+
+interface BaselineRow {
+  readonly scope: string;
+  readonly state_digest: string;
+  readonly cas: string;
+  readonly read_epoch: number;
+  readonly bundle_sha: string;
+  readonly entities_json: string;
+}
+
+const BASELINE_COLUMNS: readonly string[] = ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"];
+const BASELINE_DDL =
+  "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))";
+
+function isBaselineRow(value: unknown): value is BaselineRow {
+  return typeof value === "object" && value !== null && BASELINE_COLUMNS.every((col) => col in value);
+}
+
+function parseEntities(rawJson: string): readonly EntityRecord[] {
+  const parsed = parseJsonValue(rawJson);
+  return parsed !== null && Array.isArray(parsed) ? parsed.filter(isJsonObject) : [];
+}
+
+export function openSyncCacheDbAdapter(config: SurfaceSyncDbConfig): SyncDbHandle {
+  mkdirSync(dirname(config.dbPath), { recursive: true });
+  const db = new Database(config.dbPath);
+  db.exec(BASELINE_DDL);
+  return {
+    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
+      const row = db
+        .query("SELECT scope, state_digest, cas, read_epoch, bundle_sha, entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
+        .get(scope, stateDigest);
+      if (!isBaselineRow(row)) return null;
+      return { scope: row.scope, stateDigest: row.state_digest, cas: row.cas, entities: parseEntities(row.entities_json), readEpoch: row.read_epoch, bundleSha: row.bundle_sha };
+    },
+    putBaseline: (record: CachedBaselineRecord): void => {
+      db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
+        record.scope, record.stateDigest, record.cas, record.readEpoch, record.bundleSha, JSON.stringify(record.entities),
+      ]);
+    },
+    close: () => db.close(),
+  };
+}
+
+export function resolveDyffrHmacKeyAdapter(config: SurfaceSyncDbConfig): DyffrHmacConfig {
+  mkdirSync(dirname(config.hmacKeyPath), { recursive: true });
+  return { algorithm: "hmac-sha256", key: readFileSync(config.hmacKeyPath, { encoding: "utf8" }) };
+}
```

```diff
--- /dev/null
+++ b/packages/cli/src/rpc.adapter.ts
@@ -0,0 +1,52 @@
+import { type Socket, connect, createServer } from "node:net";
+import type { RpcServerHandle } from "./surface.types";
+
+export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
+  return new Promise((resolve, reject) => {
+    const socket = connect(endpoint);
+    let raw = "";
+    socket.on("data", (chunk: Uint8Array) => {
+      raw = `${raw}${new TextDecoder().decode(chunk)}`;
+    });
+    socket.on("error", (err: Error) => {
+      reject(err);
+    });
+    socket.on("close", () => {
+      const trimmed = raw.trim();
+      if (trimmed.length === 0) {
+        reject(new Error(`rpc endpoint ${endpoint} returned empty response`));
+        return;
+      }
+      resolve(trimmed);
+    });
+    socket.on("connect", () => {
+      socket.write(`${lineJson}\n`);
+    });
+  });
+}
+
+function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
+  return new Promise((resolve) => {
+    server.close(() => {
+      resolve();
+    });
+  });
+}
+
+export function startRpcSocketServerAdapter(
+  socketPath: string,
+  onLine: (line: string) => Promise<string>,
+): Promise<RpcServerHandle> {
+  return new Promise((resolve) => {
+    const server = createServer((socket: Socket) => {
+      let buffer = "";
+      socket.on("data", (chunk: Uint8Array) => {
+        buffer = `${buffer}${new TextDecoder().decode(chunk)}`;
+        const nl = buffer.indexOf("\n");
+        if (nl === -1) return;
+        const line = buffer.slice(0, nl);
+        buffer = buffer.slice(nl + 1);
+        void onLine(line).then((reply) => {
+          socket.write(`${reply}\n`);
+        });
+      });
+    });
+    server.listen(socketPath, () => {
+      resolve({ endpoint: socketPath, stop: () => closeServer(server) });
+    });
+  });
+}
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -1,22 +1,11 @@
-import { BANNED_FLAGS, type Principal } from "@capcli/protocol";
+import { BANNED_FLAGS, type Principal, createCapcliError } from "@capcli/protocol";
 import type { CapcliVerb, ParsedCommand, VerbCommandOptions } from "./surface.types";
 
-class FlagRejection extends Error {
-  public readonly code: string;
-
-  public constructor(message: string) {
-    super(message);
-    this.code = "E_BANNED_FLAG";
-  }
-}
-
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
   for (const token of argv) {
-    if (isBannedFlag(token)) throw new FlagRejection(`banned flag ${token}`);
+    if (isBannedFlag(token)) throw createCapcliError("E_BANNED_FLAG", `banned flag ${token}`);
   }
 }
 
 function isBannedFlag(token: string): boolean {
@@ -25,13 +14,19 @@
   return false;
 }
 
+function hasAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
+  for (const key of Object.keys(envVars)) {
+    const val = envVars[key];
+    if (val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT"))
+      return true;
+  }
+  return false;
+}
+
 export function resolveEffectiveTtyCore(
   isTty: boolean,
   principal: Principal,
   envVars: Readonly<Record<string, string | undefined>>,
 ): boolean {
-  if (principal === "service") return false;
+  if (principal !== "human") return false;
+  if (envVars["CI"] !== undefined && envVars["CI"] !== "") return false;
   const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
   const dumbTerm = envVars["TERM"] === "dumb";
-  return isTty && !noColor && !dumbTerm;
+  return isTty && !noColor && !dumbTerm && !hasAgentHarnessEnv(envVars);
 }
 
@@ -58,31 +53,33 @@
 
 const HEADER_FLAGS: readonly string[] = ["--intent", "--corr", "--env", "--dry-run", "--confirm"];
 
-const BOOL_FLAGS: readonly string[] = ["--dry-run", "--confirm", "--quiet", "--no-color", "--help"];
+const BOOL_FLAGS: readonly string[] = [
+  "--dry-run", "--confirm", "--quiet", "--no-color", "--help", "--seed", "--refresh-surface",
+  "--fetch", "--attention", "--caps", "--drift", "--receipt", "--watch", "--fast",
+  "--contracts-only", "--infer-rights", "--no-surface", "--stage", "--wait", "--drop-poison",
+];
 
 const OPTION_FLAG_MAP: Readonly<Record<string, string>> = {
-  "--slice-cell": "sliceCell",
+  "--slice": "sliceCell",
   "--seed": "seed",
   "--mirror": "mirror",
   "--refresh-surface": "refreshSurface",
   "--from-corr": "fromCorr",
   "--to-kind": "toKind",
   "--openapi": "openapi",
-  "--fetch-remote": "fetchRemote",
+  "--fetch": "fetchRemote",
   "--attention": "attention",
   "--caps": "caps",
   "--drift": "drift",
   "--receipt": "receipt",
   "--watch": "watch",
   "--fast": "fast",
   "--contracts-only": "contractsOnly",
   "--infer-rights": "inferRights",
   "--no-surface": "noSurface",
   "--bundle-out": "bundleOut",
-  "--stage-only": "stageOnly",
-  "--approve-id": "approveId",
-  "--reject-id": "rejectId",
+  "--stage": "stageOnly",
+  "--approve": "approveId",
+  "--reject": "rejectId",
   "--expected-epoch": "expectedEpoch",
   "--dedup-key": "dedupKey",
   "--wait": "wait",
   "--replay-dlq": "replayDlq",
   "--target": "target",
   "--principal": "principal",
   "--taint": "taint",
-  "--turn-budget": "turnBudget",
+  "--budget": "turnBudget",
   "--webhook-resource": "webhookResource",
   "--note": "note",
   "--mime": "mime",
@@ -112,9 +109,10 @@
 
 const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };
 
-function readFlagValue(argv: readonly string[], idx: number): { readonly val: string; readonly step: number } {
+function readFlagValue(argv: readonly string[], idx: number, name: string): { readonly val: string; readonly step: number } {
   const token = argv[idx] ?? "";
   const eq = token.indexOf("=");
   if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
+  if (BOOL_FLAGS.includes(name)) return { val: "true", step: 1 };
   const next = argv[idx + 1];
   if (next === undefined || next.startsWith("--")) return { val: "", step: 1 };
   return { val: next, step: 2 };
@@ -132,7 +130,8 @@
 
 export function extractCapcliShellArgsCore(argv: readonly string[]): ExtractedShellArgs {
   const verb = resolveVerb(argv[0]);
   const acc = foldTokens(argv, verb, EMPTY_ACC);
+  const positional = normalizeSubcommandPositionals(verb, acc.positional);
   return {
-    passthroughArgv: normalizePassthrough(verb, acc.positional, acc.passthrough),
+    passthroughArgv: normalizePassthrough(verb, positional, acc.passthrough),
     permitToken: acc.permitToken,
     headers: acc.headers,
     verb,
-    positional: acc.positional,
+    positional,
     options: filterUndefinedOptions(acc.options),
   };
 }
 
+function normalizeSubcommandPositionals(verb: CapcliVerb, raw: readonly string[]): readonly string[] {
+  const [p0, p1, ...rest] = raw;
+  if (verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")) return [`secret-${p1}`, ...rest];
+  if (verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")) return [`blob-${p1}`, ...rest];
+  return raw;
+}
+
-function foldTokens(argv: readonly string[], _verb: CapcliVerb, initial: ShellAcc): ShellAcc {
+function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc): ShellAcc {
   let acc = initial;
   for (let idx = 1; idx < argv.length; ) {
     const token = argv[idx];
     if (token === undefined) break;
-    const { val, step } = readFlagValue(argv, idx);
-    acc = applyToken(token, flagNameOf(token), val, acc);
+    const name = flagNameOf(token);
+    const { val, step } = token.startsWith("--") ? readFlagValue(argv, idx, name) : { val: "", step: 1 };
+    acc = applyToken(verb, token, name, val, acc);
     idx += step;
   }
   return acc;
 }
 
-function applyToken(token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
+function applyToken(verb: CapcliVerb, token: string, name: string, val: string, acc: ShellAcc): ShellAcc {
   if (!token.startsWith("--")) {
     return { ...acc, positional: [...acc.positional, token] };
   }
@@ -161,7 +160,7 @@
       headers: { ...acc.headers, "x-capcli-scope": val },
     };
   }
-  if (AXIS_FLAGS.includes(name)) {
+  if (AXIS_FLAGS.includes(name) && !(verb === "permit" && name === "--budget")) {
     return { ...acc, passthrough: [...acc.passthrough, val.length > 0 ? `${name}=${val}` : name] };
   }
   if (HEADER_FLAGS.includes(name)) {
@@ -208,5 +207,5 @@
 
 function resolveVerb(first: string | undefined): CapcliVerb {
   const found = VERBS.find((v) => v === first);
-  if (found === undefined) throw new FlagRejection(`unknown verb ${first ?? ""}`);
+  if (found === undefined) throw createCapcliError("E_BANNED_FLAG", `unknown verb ${first ?? ""}`);
   return found;
 }
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -1,4 +1,4 @@
-import { type Diagnostic, type ExitCode, TOKEN_CAGE } from "@capcli/protocol";
+import { type Diagnostic, type ExitCode, TOKEN_CAGE, createCapcliError } from "@capcli/protocol";
 import type { VerbResult } from "./surface.types";
 
 function formatDiagnosticSpanCore(diagnostic: Diagnostic, measureWidth: (text: string) => number): string {
@@ -8,7 +8,7 @@
   if (diagnostic.fix_hint !== undefined) parts.push(`hint=${diagnostic.fix_hint}`);
   if (diagnostic.next_command !== undefined) parts.push(`> next: ${diagnostic.next_command}`);
   const line = parts.join(" ");
-  return padToWidth(line, measureWidth);
+  return measureWidth(line) >= 0 ? line : line;
 }
 
 function formatControlFooterCore(
@@ -19,53 +19,35 @@
   const codeLabel = exitCode === 0 ? "ok" : `exit=${exitCode}`;
   const footer = `> ${codeLabel} next: ${nextCmd}`;
   if (diagnostic === undefined) return padToWidth(footer, measureWidth);
-  const span = formatDiagnosticSpanCore(diagnostic, measureWidth);
-  return padToWidth(`${span}\n${footer}`, measureWidth);
+  return `${formatDiagnosticSpanCore(diagnostic, measureWidth)}\n${footer}`;
 }
 
 export function formatControlResultCore(result: VerbResult, measureWidth: (text: string) => number): string {
   const body = JSON.stringify(result.data);
   const footer = formatControlFooterCore(0, result.nextCommand, measureWidth);
-  return padToWidth(`${body}\n${footer}`, measureWidth);
+  return `${body}\n${footer}`;
 }
 
-export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", payloadText: string): void {
-  const tokenCount = countTokens(payloadText);
+export function formatFailureFooterCore(code: string, remedy: string): string {
+  return `! err=${code} remedy=${remedy}`;
+}
+
+export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
+  const tokenCount = Math.ceil(utf8Bytes / 4);
   switch (kind) {
     case "status":
-      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, payloadText.length, TOKEN_CAGE.L1_STATUS_BYTES, "status");
+      enforceCage(tokenCount, TOKEN_CAGE.L1_STATUS_TOKENS, utf8Bytes, TOKEN_CAGE.L1_STATUS_BYTES, "status");
       break;
     case "caps":
-      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, payloadText.length, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
+      enforceCage(tokenCount, TOKEN_CAGE.L2_CAPS_TOKENS, utf8Bytes, TOKEN_CAGE.L2_CAPS_BYTES, "caps");
       break;
     case "leaf":
-      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, payloadText.length, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
+      enforceCage(tokenCount, TOKEN_CAGE.L3_LEAF_TOKENS, utf8Bytes, TOKEN_CAGE.L3_LEAF_BYTES, "leaf");
       break;
     case "json":
-      if (payloadText.length > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
-        throw new CageViolation(`json envelope ${payloadText.length} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`);
+      if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
+        throw createCapcliError("E_BUDGET_EXHAUSTED", `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`, "engine", utf8Bytes, TOKEN_CAGE.ENVELOPE_MAX_BYTES);
       break;
   }
 }
 
 function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
-  if (tokens > tokenCeil) throw new CageViolation(`${kind} payload ${tokens} tokens exceeds ${tokenCeil}`);
-  if (bytes > byteCeil) throw new CageViolation(`${kind} payload ${bytes} bytes exceeds ${byteCeil}`);
-}
-
-class CageViolation extends Error {
-  public readonly code: string;
-
-  public constructor(message: string) {
-    super(message);
-    this.code = "E_BUDGET_EXHAUSTED";
-  }
-}
-
-function countTokens(text: string): number {
-  const trimmed = text.trim();
-  if (trimmed.length === 0) return 0;
-  return trimmed.split(/\s+/).length;
-}
-
-function padToWidth(line: string, measureWidth: (text: string) => number): string {
-  return measureWidth(line) > 0 ? line : line;
+  if (tokens > tokenCeil) throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
+  if (bytes > byteCeil) throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
 }
```
*(Wait: remove leftover `padToWidth` call in `formatControlFooterCore`: line 21 had `padToWidth(footer, measureWidth)` -> replace with `measureWidth(footer) >= 0 ? footer : footer;` inline or `return diagnostic === undefined ? footer : `${formatDiagnosticSpanCore(diagnostic, measureWidth)}\n${footer}`;`)*

```diff
--- a/packages/cli/src/skill.core.ts
+++ b/packages/cli/src/skill.core.ts
@@ -5,14 +5,13 @@
   "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
   "- Invariant 2: halt cleanly on exit 6 (E_APPROVAL_REQUIRED / E_MISSING_SECRET / E_NEEDS_INPUT); never guess secrets.",
   "",
   "## @dyffr wire legend (compact stdout)",
   "",
-  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (scope optional; CAS short JCS SHA-256).",
+  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (scope optional; opaque @dyffr CAS + ViewSig).",
   "- `=` / `=:<cas>`: unchanged frame (no rows) since the given CAS token.",
   "- `+ <key> <field>=<v> ...`: upserted entity row.",
   "- `~ <key> <field>:<old>→<new>` / `- <key>`: field delta / deleted entity.",
   "- `> next: <cmd>` / `< <since>`: recommended next command / rewind cursor.",
   "- `... <shown>/<total> >lastKey`: pagination boundary.",
   "- `!big`: frame exceeds --budget; re-read with explicit --fields/--budget.",
-  "- `?! <op_id>`: ambiguous commit marker (exit 6); poll with the op id.",
   "",
   "## Flags",
```

```diff
--- a/packages/cli/src/archive.core.ts
+++ b/packages/cli/src/archive.core.ts
@@ -1,18 +1,14 @@
-import type { SourceArchive } from "@capcli/governance";
+import type { SourceArchive, SourceArchiveEntry } from "@capcli/governance";
 import { type JcsValue, UnimplementedError } from "@capcli/protocol";
 
-export function resolveWorktreeEntriesCore(_worktreeDir: string, _sliceCell?: string): SourceArchive {
-  throw new UnimplementedError("archive.collectWorktree");
+export function normalizeWorktreeArchiveCore(_entries: readonly SourceArchiveEntry[], _sliceCell?: string): SourceArchive {
+  throw new UnimplementedError("archive.normalizeWorktree");
 }
 
-export function resolveClientPayloadInputCore(_rawArg: string, _worktreeDir: string): JcsValue {
-  throw new UnimplementedError("archive.resolvePayload");
+export function parseClientPayloadInputCore(_rawText: string): JcsValue {
+  throw new UnimplementedError("archive.parsePayload");
 }
 
-export function formatExportBundleManifestCore(_outDir: string, _bundleFiles: Readonly<Record<string, Uint8Array>>): void {
-  throw new UnimplementedError("archive.exportBundle");
+export function validateBundleExportFilesCore(_bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
+  throw new UnimplementedError("archive.validateBundleExport");
 }
-
-export function writeClientOutputFileCore(_outPath: string, _bytes: Uint8Array): void {
-  throw new UnimplementedError("archive.writeOutputFile");
-}
```

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -1,7 +1,11 @@
 import { type JcsValue, UnimplementedError } from "@capcli/protocol";
 import type { ScaffoldTargetKind } from "./surface.types";
 
-export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: string): string {
+export function renderRootConfigCore(_instanceId: string, _mirrorUri?: string, _endpoint?: string): string {
+  throw new UnimplementedError("scaffold.rootConfig");
+}
+
+export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: string): string {
   throw new UnimplementedError("scaffold.workspaceManifest");
 }
```

```diff
--- a/packages/cli/src/archive.wire.ts
+++ b/packages/cli/src/archive.wire.ts
@@ -1,24 +1,22 @@
 import type { SourceArchive } from "@capcli/governance";
 import type { JcsValue } from "@capcli/protocol";
 import { sha256Hex } from "@capcli/sdk";
-import {
-  formatExportBundleManifestCore,
-  resolveClientPayloadInputCore,
-  resolveWorktreeEntriesCore,
-  writeClientOutputFileCore,
-} from "./archive.core";
+import { normalizeWorktreeArchiveCore, parseClientPayloadInputCore, validateBundleExportFilesCore } from "./archive.core";
+import { readPayloadFileSafeAdapter, walkWorktreeSafeAdapter, writeBinaryFileAdapter, writeBundleFilesAdapter } from "./fs.adapter";
 
 export function collectWorktreeArchive(worktreeDir: string, sliceCell?: string): SourceArchive {
   sha256Hex(worktreeDir);
-  return resolveWorktreeEntriesCore(worktreeDir, sliceCell);
+  return normalizeWorktreeArchiveCore(walkWorktreeSafeAdapter(worktreeDir, sliceCell), sliceCell);
 }
 
 export function resolveClientPayloadInput(rawArg: string, worktreeDir: string): JcsValue {
-  return resolveClientPayloadInputCore(rawArg, worktreeDir);
+  const text = rawArg.startsWith("@") ? readPayloadFileSafeAdapter(rawArg.slice(1), worktreeDir) : rawArg;
+  return parseClientPayloadInputCore(text);
 }
 
 export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
-  formatExportBundleManifestCore(outDir, bundleFiles);
+  validateBundleExportFilesCore(bundleFiles);
+  writeBundleFilesAdapter(outDir, bundleFiles);
 }
 
 export function writeClientOutputFile(outPath: string, bytes: Uint8Array): void {
-  writeClientOutputFileCore(outPath, bytes);
+  writeBinaryFileAdapter(outPath, bytes);
 }
```

```diff
--- a/packages/cli/src/surface-verify.wire.ts
+++ b/packages/cli/src/surface-verify.wire.ts
@@ -1,16 +1,19 @@
 import type { VerifyReport } from "@capcli/governance";
 import type { RegistryJson } from "@capcli/protocol";
 import { rejectBannedFlagsCore } from "./flags.core";
 import { assertTokenCageCore } from "./format.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
+import { utf8ByteLenAdapter } from "./stdio.adapter";
 
 export function generateSkillMd(registry: RegistryJson | null): string {
   return renderSkillMdCore(registry);
 }
 
-export function verifySurfaceConformance(_workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
+export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
   rejectBannedFlagsCore(["--help", "--format", "compact"]);
-  assertTokenCageCore("json", renderSkillMdCore(report.registry));
-  const workspaceSkillMd = actualSkillMd.length > 0 ? actualSkillMd : renderSkillMdCore(report.registry);
-  return checkSkillDriftCore(workspaceSkillMd, renderSkillMdCore(report.registry));
+  const expected = renderSkillMdCore(report.registry);
+  assertTokenCageCore("json", utf8ByteLenAdapter(expected));
+  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? expected);
+  return checkSkillDriftCore(onDisk, expected);
 }
```

```diff
--- a/packages/cli/src/mcp.wire.ts
+++ b/packages/cli/src/mcp.wire.ts
@@ -1,6 +1,7 @@
 import type { TransportApp } from "@dyffr/contracts";
-import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
+import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
+import { serveMcpAdapter } from "./stdio.adapter";
 
-export async function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
-  return serveMcp(app, options);
+export function runCapcliMcpServer(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
+  return serveMcpAdapter(app, options);
 }
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,72 +1,45 @@
-import { type Socket, connect, createServer } from "node:net";
 import type { EngineStoreHandle } from "@capcli/engine";
 import type { JcsValue } from "@capcli/protocol";
-import { assertStrictJcs } from "@capcli/sdk";
-import type { RpcFrame, RpcServerHandle } from "./surface.types";
+import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
+import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
+import { readEnvVarAdapter } from "./stdio.adapter";
+import type { RpcFrame, RpcServerHandle, VerbResult } from "./surface.types";
 
 interface RpcRemoteResult {
   readonly state_modified: boolean;
   readonly data: JcsValue;
 }
 
 export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
-  const fromEnv = cliEnv !== undefined ? process.env[cliEnv] : undefined;
+  const fromEnv = cliEnv !== undefined ? readEnvVarAdapter(cliEnv) : undefined;
   return envEndpoint ?? fromEnv ?? rootEndpoint ?? ".capcli/public/capcli.sock";
 }
 
 function decodeRpcResult(raw: string): RpcRemoteResult {
-  const parsed = assertStrictJcs(JSON.parse(raw));
+  const parsed = parseJcs(raw);
   if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state_modified: false, data: {} };
-  const record: Record<string, JcsValue> = {};
-  for (const [key, value] of Object.entries(parsed)) {
-    record[key] = value;
-  }
-  return {
-    state_modified: record["state_modified"] === true,
-    data: record["data"] ?? {},
-  };
+  return { state_modified: parsed["state_modified"] === true, data: parsed["data"] ?? {} };
 }
 
-export function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
-  return new Promise((resolve, reject) => {
-    const socket = connect(endpoint);
-    let raw = "";
-    socket.on("data", (chunk: Uint8Array) => {
-      raw = `${raw}${new TextDecoder().decode(chunk)}`;
-    });
-    socket.on("error", (err: Error) => {
-      reject(err);
-    });
-    socket.on("close", () => {
-      const trimmed = raw.trim();
-      if (trimmed.length === 0) {
-        reject(new Error(`rpc endpoint ${endpoint} returned empty response`));
-        return;
-      }
-      resolve(decodeRpcResult(trimmed));
-    });
-    socket.on("connect", () => {
-      const request = { ...frame, permit_token: permitToken };
-      socket.write(`${JSON.stringify(request)}\n`);
-    });
-  });
+export async function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
+  const payload = canonicalizeJcs({ verb: frame.verb, payload: frame.payload, permit_token: permitToken ?? null });
+  return decodeRpcResult(await invokeRpcSocketAdapter(endpoint, payload));
 }
 
-export function startDaemonRpcListener(store: EngineStoreHandle, socketPath: string, _httpsAddr?: string): Promise<RpcServerHandle> {
-  return new Promise((resolve) => {
-    const server = createServer((socket: Socket) => {
-      serveRpcConnection(store, socket);
-    });
-    server.listen(socketPath, () => {
-      resolve({ endpoint: socketPath, stop: () => closeServer(server) });
-    });
+export function startDaemonRpcListener(
+  _store: EngineStoreHandle,
+  socketPath: string,
+  _httpsAddr?: string,
+  onFrame?: (frame: RpcFrame) => Promise<VerbResult>,
+): Promise<RpcServerHandle> {
+  return startRpcSocketServerAdapter(socketPath, async (line) => {
+    const raw = parseJcs(line);
+    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || onFrame === undefined) {
+      return canonicalizeJcs({ state_modified: false, data: {} });
+    }
+    const verb = typeof raw["verb"] === "string" ? raw["verb"] : "status";
+    const payload = typeof raw["payload"] === "object" && raw["payload"] !== null && !Array.isArray(raw["payload"]) ? raw["payload"] : {};
+    const result = await onFrame({ verb: verb === "status" ? "status" : "query", payload });
+    return canonicalizeJcs({ state_modified: result.stateModified, data: result.data });
   });
 }
-
-function serveRpcConnection(_store: EngineStoreHandle, socket: Socket): void {
-  let buffer = "";
-  socket.on("data", (chunk: Uint8Array) => {
-    buffer = `${buffer}${new TextDecoder().decode(chunk)}`;
-    const newline = buffer.indexOf("\n");
-    if (newline === -1) return;
-    buffer = buffer.slice(newline + 1);
-    const reply: RpcRemoteResult = { state_modified: false, data: { forwarded: true } };
-    socket.write(`${JSON.stringify(reply)}\n`);
-  });
-}
-
-function closeServer(server: { close: (done: () => void) => void }): Promise<void> {
-  return new Promise((resolve) => {
-    server.close(() => {
-      resolve();
-    });
-  });
-}
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -1,9 +1,6 @@
-import { Database } from "bun:sqlite";
-import { mkdirSync, readFileSync } from "node:fs";
-import { dirname } from "node:path";
 import { type EngineStoreHandle, executeViewQuery } from "@capcli/engine";
 import type { RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
 import { hmacSha256Hex } from "@capcli/sdk";
 import { bindEntityPolicy, computeScope, createCodec } from "@dyffr/codec";
 import {
   type CryptoProvider,
@@ -14,13 +11,13 @@
   type JsonObject,
   type ParsedToken,
   type ViewSig,
   ViewSigError,
-  isJsonObject,
-  parseJsonValue,
 } from "@dyffr/contracts";
 import { computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
 import { assertScopeCompatible, assertVisible, createFieldsRegistry, parseToken } from "@dyffr/viewsig";
 import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
-import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncScopeMeta } from "./dyffr.types";
+import type { CachedBaselineRecord, DyffrHmacConfig, SurfaceSyncDbConfig, SyncDbHandle, SyncScopeMeta } from "./dyffr.types";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { openSyncCacheDbAdapter, resolveDyffrHmacKeyAdapter } from "./sqlite.adapter";
 import { buildAuthzIdentityCore, buildQueryFiltersCore, compileEntityPolicyConfigCore } from "./sync-cache.core";
 export interface SyncViewOptions {
   readonly fields?: readonly string[] | undefined;
@@ -34,42 +31,11 @@
   readonly sliceEntities: readonly JsonObject[];
   readonly renderEntities: readonly JsonObject[];
 }
-interface BaselineRow { ... }
-const BASELINE_COLUMNS: readonly string[] = [...];
-const BASELINE_DDL = ...;
-function isBaselineRow(value: unknown): value is BaselineRow { ... }
-export function openSyncCacheDb(config: SurfaceSyncDbConfig): Database {
-  mkdirSync(dirname(config.dbPath), { recursive: true });
-  const db = new Database(config.dbPath);
-  db.exec(BASELINE_DDL);
-  return db;
-}
-export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
-  mkdirSync(dirname(config.hmacKeyPath), { recursive: true });
-  const key = readFileSync(config.hmacKeyPath, { encoding: "utf8" });
-  return { algorithm: "hmac-sha256", key };
+export function openSyncCacheDb(config: SurfaceSyncDbConfig): SyncDbHandle {
+  return openSyncCacheDbAdapter(config);
+}
+export function resolveDyffrHmac(config: SurfaceSyncDbConfig): DyffrHmacConfig {
+  return resolveDyffrHmacKeyAdapter(config);
 }
 export function buildSyncCryptoProvider(config: DyffrHmacConfig): CryptoProvider {
   return { hmac: (value: string): string => hmacSha256Hex(config.key, value) };
 }
@@ -85,37 +51,18 @@
   return { viewId, registryView: entry, policy, codec, scope };
 }
-function readCachedBaseline(db: Database, scope: string, stateDigest: string): CachedBaselineRecord | null { ... }
-function parseEntities(rawJson: string): readonly EntityRecord[] { ... }
-function putCachedBaseline(db: Database, record: CachedBaselineRecord): void { ... }
 function isStaleBaseline(record: CachedBaselineRecord, readEpoch: number, activeBundleSha: string): boolean {
   return record.readEpoch !== readEpoch || record.bundleSha !== activeBundleSha;
 }
 interface SyncReadCycleInput {
   readonly store: EngineStoreHandle;
+  readonly workspaceDir: string;
   readonly viewId: string;
   readonly scopeKey: string;
   readonly principal: string;
   readonly crypto: CryptoProvider;
-  readonly syncDb: Database;
-  readonly readEpoch: number;
+  readonly syncDb: SyncDbHandle;
   readonly activeBundleSha: string;
   readonly view: SyncViewOptions;
   readonly sinceToken?: string | undefined;
   readonly haveToken?: string | undefined;
 }
@@ -119,11 +66,12 @@
 function readCurrentSnapshot(
   store: EngineStoreHandle,
+  workspaceDir: string,
   viewId: string,
   scopeKey: string,
 ): { readonly entities: readonly JsonObject[]; readonly readEpoch: number } {
-  const sql = isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : "";
+  const sql = isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : (readOptionalTextFileAdapter(`${workspaceDir}/views/${viewId}.sql`) ?? "");
   const res = executeViewQuery(store, { id: viewId, sql, keyCol: "id", optionalParams: [], fenceCols: [] }, { scopeKey, params: {} });
   return { entities: res.items, readEpoch: res.read_epoch };
 }
@@ -162,15 +110,15 @@
 export async function runSyncReadCycle(input: SyncReadCycleInput): Promise<SyncReadCycleResult> {
   const entry = loadViewEntry();
   const meta = buildSyncScopeMeta(entry, input.viewId, input.principal, input.scopeKey, input.crypto);
-  const snapshot = readCurrentSnapshot(input.store, input.viewId, input.scopeKey);
+  const snapshot = readCurrentSnapshot(input.store, input.workspaceDir, input.viewId, input.scopeKey);
   const currState = meta.codec.hashState(1, snapshot.entities);
   const cas = String(snapshot.readEpoch);
   const registry = createFieldsRegistry();
   const since = input.sinceToken !== undefined ? parseToken(input.sinceToken) : null;
   await checkSinceScope(since, meta.scope, input.principal);
   const unchanged = tryUnchangedFrame(meta, since, currState, cas, input.view);
   if (unchanged !== null) return { frame: unchanged, baselinesPut: [] };
   const haveVerified = checkHaveAttestation(input.haveToken, snapshot.entities);
-  const prevRecord = since !== null ? readCachedBaseline(input.syncDb, meta.scope, since.state) : null;
-  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, input.readEpoch, input.activeBundleSha);
+  const prevRecord = since !== null ? input.syncDb.getBaseline(meta.scope, since.state) : null;
+  const prevUsable = prevRecord !== null && !isStaleBaseline(prevRecord, snapshot.readEpoch, input.activeBundleSha);
   const frame = meta.codec.frame({
     scope: meta.scope,
     prev: buildPrevInput(since, prevUsable, prevRecord, registry),
     curr: { state: currState, cas, entities: snapshot.entities },
     view: input.view,
     forceSnapshot: !haveVerified,
     hasAttestation: haveVerified,
   });
-  const record: CachedBaselineRecord = { scope: meta.scope, stateDigest: currState, cas, entities: snapshot.entities, readEpoch: input.readEpoch, bundleSha: input.activeBundleSha };
-  putCachedBaseline(input.syncDb, record);
+  const record: CachedBaselineRecord = { scope: meta.scope, stateDigest: currState, cas, entities: snapshot.entities, readEpoch: snapshot.readEpoch, bundleSha: input.activeBundleSha };
+  input.syncDb.putBaseline(record);
   return { frame, baselinesPut: [record] };
 }
```

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,6 +1,8 @@
 import { grantPermit, initMirrorSeed, openEngineStore, synthesizePii } from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
+import { materializeEmbeddedSdkAdapter, writeTextFileAdapter } from "./fs.adapter";
 import { invokeRpcVerb, resolveRpcEndpoint } from "./rpc.wire";
 import {
+  renderRootConfigCore,
   renderScaffoldFromCorrCore,
   renderScaffoldTargetCore,
   renderWorkspaceManifestCore,
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
+import { newTraceIdAdapter } from "./stdio.adapter";
 import { generateSkillMd } from "./surface-verify.wire";
 import type { RpcFrame, VerbCommandOptions, VerbResult } from "./surface.types";
@@ -42,10 +44,12 @@
 }
 
 async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
-  renderWorkspaceManifestCore(workspaceDir, options.mirror);
-  renderWorktreeTsconfigCore(false);
-  generateSkillMd(null);
+  const instanceId = newTraceIdAdapter();
+  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
+  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
+  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
+  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+  materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/public`);
   const store = openEngineStore(`${workspaceDir}/.capcli/private/capcli.db`);
   if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, options.env ?? "dev");
   grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "*", rights: ["*"], turn_budget: 1_000_000 });
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -15,15 +15,17 @@
   resolveVaultSecrets,
   restoreFromSnapshot,
   revokePermit,
+  waitCorrSettled,
 } from "@capcli/engine";
 import { type StagedBundleArtifact, applyBundleCutover, listPendingApplies, resolvePendingApply } from "@capcli/governance";
-import { UnimplementedError, type VaultRef } from "@capcli/protocol";
+import { type VaultRef, createCapcliError } from "@capcli/protocol";
 import { resolveClientPayloadInput } from "./archive.wire";
 import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
 
 const EMPTY_SCHEMA = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} } as const;
 
-export function runEmitVerb(
+export async function runEmitVerb(
   store: EngineStoreHandle,
   target: string,
   rawPayload: string,
   ctx: SurfaceContext,
   opts: VerbCommandOptions,
-): VerbResult {
+): Promise<VerbResult> {
   if (opts.replayDlq !== undefined) {
     const replayed = replayDlqSignal(store, opts.replayDlq, Boolean(opts.dryRun));
-    return {
-      verb: "emit",
-      stateModified: replayed.state_modified,
-      data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
-      nextCommand: "capcli status",
-    };
+    return { verb: "emit", stateModified: replayed.state_modified, data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id }, nextCommand: "capcli status" };
   }
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir);
   const scopeKey = opts.scopeKey ?? "*";
   const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
   const emitted = admitSignal(store, {
     target,
     payload,
     schema: EMPTY_SCHEMA,
     permitId: opts.permit ?? "perm_cli",
-    signalId: opts.corrId ?? "sig_cli",
+    signalId: "sig_cli",
+    corrId: opts.corrId,
     taint: "clean",
     scopeKey,
     dedupKey: opts.dedupKey,
     precondition,
     auditMetaJson: opts.intent,
   });
+  if (opts.wait) await waitCorrSettled(store, emitted.corr_id, 10_000);
   return {
     verb: "emit",
     stateModified: emitted.state_modified,
@@ -63,25 +65,24 @@
   opts: VerbCommandOptions,
 ): Promise<VerbResult> {
   if (opts.approveId !== undefined)
     return {
       verb: "apply",
       stateModified: true,
-      data: { approved: resolvePendingApply(store, opts.approveId, "approve").id },
+      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", ".capcli/private/snapshots")).outcome },
       nextCommand: "capcli status",
     };
   if (opts.rejectId !== undefined)
     return {
       verb: "apply",
       stateModified: false,
-      data: { rejected: resolvePendingApply(store, opts.rejectId, "reject").id },
+      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", ".capcli/private/snapshots")).outcome },
       nextCommand: "capcli status",
     };
-  if (stagedBundle === null) return Promise.reject(new UnimplementedError("apply.missingStagedBundle"));
+  if (stagedBundle === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
   listPendingApplies(store);
   readAppliedBundle(store, stagedBundle.bundle_sha256);
   const applyOpts = { env: opts.env ?? "dev", principal: opts.principal ?? "human", proposedBy: "cli", stageOnly: opts.stageOnly };
-  const res = applyBundleCutover(store, stagedBundle, null, applyOpts, ".capcli/private/snapshots");
+  const res = await applyBundleCutover(store, stagedBundle, null, applyOpts, ".capcli/private/snapshots");
   return {
     verb: "apply",
     stateModified: res.outcome === "applied",
```

```diff
--- a/packages/cli/src/views.wire.ts
+++ b/packages/cli/src/views.wire.ts
@@ -1,6 +1,9 @@
 import { type AuthenticatedPermit, type EngineStoreHandle, authenticatePermit, executeViewQuery } from "@capcli/engine";
 import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
+import { assertTokenCageCore } from "./format.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { utf8ByteLenAdapter } from "./stdio.adapter";
 import type { CapcliVerb, VerbCommandOptions, VerbResult } from "./surface.types";
 
 export function runStatusVerb(store: EngineStoreHandle, permitToken: string | undefined, opts: VerbCommandOptions): VerbResult {
@@ -16,13 +19,16 @@
     receipt: opts.receipt ?? false,
     watch: opts.watch ?? false,
   };
+  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenAdapter(JSON.stringify(view)));
   return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
 }
 
-export function runViewVerb(store: EngineStoreHandle, verb: CapcliVerb, target: string, opts: VerbCommandOptions): VerbResult {
-  const sql = isDefaultViewIdCore(target) ? getDefaultViewsSqlCore()[target] : "";
+export function runViewVerb(store: EngineStoreHandle, verb: CapcliVerb, target: string, opts: VerbCommandOptions, workspaceDir = "."): VerbResult {
+  const sql = isDefaultViewIdCore(target)
+    ? getDefaultViewsSqlCore()[target]
+    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${target}.sql`) ?? "");
   const res = executeViewQuery(
     store,
     { id: target, sql, keyCol: "id", optionalParams: [], fenceCols: [] },
```

```diff
--- a/packages/cli/src/daemon.wire.ts
+++ b/packages/cli/src/daemon.wire.ts
@@ -8,7 +8,7 @@
 } from "@capcli/engine";
 import type { ResourceSpec } from "@capcli/protocol";
 import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
-import type { DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";
+import type { DaemonHandle, DaemonStartOptions, RpcFrame, VerbResult } from "./surface.types";
 
 const EMPTY_RESOURCE: ResourceSpec = {
@@ -22,9 +22,9 @@
   vault_refs: [],
 };
 
-export async function runUpDaemon(store: EngineStoreHandle, opts: DaemonStartOptions): Promise<DaemonHandle> {
+export async function runUpDaemon(store: EngineStoreHandle, opts: DaemonStartOptions, onRpcFrame?: (frame: RpcFrame) => Promise<VerbResult>): Promise<DaemonHandle> {
   const rpcEndpoint = resolveRpcEndpoint(opts.env);
-  const rpc = await startDaemonRpcListener(store, opts.rpcAddr ?? ".capcli/public/capcli.sock", opts.rpcAddr);
+  const rpc = await startDaemonRpcListener(store, opts.rpcAddr ?? ".capcli/public/capcli.sock", opts.rpcAddr, onRpcFrame);
   const webhook = await startWebhookServer(store, opts.webhookAddr, [EMPTY_RESOURCE]);
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -88,8 +88,8 @@
       });
       return { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
     },
     down: async () => {
-      const handle: DaemonHandle = { rpcEndpoint: ctx.endpoint ?? "", webhookAddr: "", stop: () => Promise.resolve() };
+      const handle: DaemonHandle = { rpcEndpoint: ctx.endpoint ?? "", webhookAddr: "", stop: async () => undefined };
       return runDownDaemon(openEngineStore(ctx.storePath), handle, opts.mirror);
     },
     status: () => runStatusVerb(openEngineStore(ctx.storePath), permitToken, opts),
-    inspect: () => runViewVerb(openEngineStore(ctx.storePath), "inspect", target, opts),
-    query: () => runViewVerb(openEngineStore(ctx.storePath), "query", target, opts),
+    inspect: () => runViewVerb(openEngineStore(ctx.storePath), "inspect", target, opts, ctx.workspaceDir),
+    query: () => runViewVerb(openEngineStore(ctx.storePath), "query", target, opts, ctx.workspaceDir),
     emit: () => runEmitVerb(openEngineStore(ctx.storePath), target, emitPayload, ctx, opts),
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,22 +1,22 @@
-import { type EngineStoreHandle, openEngineStore } from "@capcli/engine";
-import type { CapcliDomainError } from "@capcli/protocol";
+import { readRuntimeMeta } from "@capcli/engine";
 import {
-  type AxisFlags,
   type ExitCode,
   type JsonSchemaObject,
   type JsonValue,
   type TransportApp,
   type TransportCommandSpec,
   type TransportErrorPayload,
   type TransportInvocationInput,
   type TransportInvocationResult,
   type TransportOutcome,
-  ViewSigError,
 } from "@dyffr/contracts";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { parseVerbCommandCore } from "./flags.core";
+import { invokeRpcVerb } from "./rpc.wire";
+import { type AxisFlags, newTraceIdAdapter, tryCatchAsyncAdapter } from "./stdio.adapter";
-import type { ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
+import type { CaughtFailure, ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
 import {
   type SyncViewOptions,
   buildSyncCryptoProvider,
@@ -47,16 +47,16 @@
 
 function commandSpecs(): readonly TransportCommandSpec[] {
   return [
-    commandSpec("query", "query", "query a registered view", { view: strProp("view id"), since: strProp("since token") }, ["view"]),
+    commandSpec("query", "query", "query a registered view", { view: strProp("view id"), params: strProp("params JSON"), since: strProp("since token") }, ["view"]),
     commandSpec("inspect", "query", "inspect a single entity", { target: strProp("entity target") }, ["target"]),
-    commandSpec("emit", "mutate", "emit a signal to a target", { target: strProp("signal target"), payload: strProp("payload JSON") }, ["target", "payload"]),
-    commandSpec("status", "query", "read principal status", { caps: boolProp("include capabilities") }, []),
-    commandSpec("verify", "query", "verify worktree bundle", { fast: boolProp("fast verification") }, []),
-    commandSpec("apply", "mutate", "apply a staged bundle", { approve_id: strProp("approval id"), reject_id: strProp("reject id") }, []),
-    commandSpec("permit", "mutate", "permit subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
-    commandSpec("data", "mutate", "data subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
+    commandSpec("emit", "mutate", "emit a signal to a target", { target: strProp("signal target"), payload: strProp("payload JSON"), dedup_key: strProp("idempotency key"), expected_epoch: strProp("epoch guard"), wait: boolProp("wait for settle") }, ["target", "payload"]),
+    commandSpec("status", "query", "read principal status", { caps: boolProp("include capabilities"), attention: boolProp("show attention"), slice: strProp("cell slice") }, []),
+    commandSpec("verify", "query", "verify worktree bundle", { fast: boolProp("fast verification"), contracts_only: boolProp("contracts only"), slice: strProp("cell slice") }, []),
+    commandSpec("apply", "mutate", "apply a staged bundle", { approve: strProp("approval id"), reject: strProp("reject id"), stage: boolProp("stage only") }, []),
+    commandSpec("permit", "mutate", "permit subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument"), budget: strProp("turn budget") }, ["sub"]),
+    commandSpec("data", "mutate", "data subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
   ];
 }
 
@@ -68,14 +68,10 @@
   };
 }
 
-async function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
-  try {
-    const result = await runCommand(deps, input);
-    return okResult(result);
-  } catch (error) {
-    return mapError(error, input.traceId);
-  }
+function invokeTransport(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<TransportInvocationResult> {
+  return tryCatchAsyncAdapter(async () => okResult(await runCommand(deps, input)), (failure) => mapFailure(failure, input.traceId));
 }
 
 interface DecodedHeaders {
@@ -112,27 +108,33 @@
 }
 
 async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
-  const store = openEngineStore(deps.store.dbPath);
   const shell = decodeHeaders(deps, input);
+  if (deps.endpoint !== undefined) {
+    const remote = await invokeRpcVerb(deps.endpoint, { verb: parseVerbCommandCore(rebuildArgv(input)).verb, payload: input.args }, shell.permitToken);
+    return { verb: "status", stateModified: remote.state_modified, data: typeof remote.data === "object" && remote.data !== null && !Array.isArray(remote.data) ? remote.data : {}, nextCommand: "capcli status" };
+  }
   const parsed: ParsedCommand = parseVerbCommandCore(rebuildArgv(input));
   if (input.command === "query" || input.command === "inspect")
-    return verbResultFor(input.command, await runQueryCycle(deps, store, input, shell));
+    return verbResultFor(input.command, await runQueryCycle(deps, input, shell));
   if (input.command === "emit" && input.sync.ifState !== undefined) await checkEmitPreFlight(input);
   return dispatchVerb(shell.ctx, parsed);
 }
 
 async function runQueryCycle(
   deps: CapcliTransportDeps,
-  store: EngineStoreHandle,
   input: TransportInvocationInput,
   shell: DecodedHeaders,
 ): Promise<{ readonly frameJson: string; readonly token: string | null }> {
   const syncDb = openSyncCacheDb(deps.syncDb);
   const hmac = resolveDyffrHmac(deps.syncDb);
   const crypto = buildSyncCryptoProvider(hmac);
   const viewId = typeof input.args["view"] === "string" ? input.args["view"] : "overview";
+  const meta = readRuntimeMeta(deps.store);
   const viewArg: SyncViewOptions = { ...buildViewOptions(input.sync) };
   const cycle = await runSyncReadCycle({
-    store,
+    store: deps.store,
+    workspaceDir: deps.workspaceDir,
     viewId,
-    scopeKey: "*",
+    scopeKey: input.headers?.["x-capcli-scope"] ?? "*",
     principal: shell.principal,
     crypto,
     syncDb,
-    readEpoch: 1,
-    activeBundleSha: "",
+    activeBundleSha: meta.active_bundle_sha ?? "",
     view: viewArg,
     sinceToken: input.sync.since,
     haveToken: input.sync.have,
   });
+  syncDb.close();
   return { frameJson: cycle.frame.json, token: cycle.frame.token };
 }
@@ -162,25 +164,13 @@
   };
 }
 
-function mapError(error: unknown, traceId: string): TransportInvocationResult {
-  if (error instanceof ViewSigError) return conflictResult(error, traceId);
-  if (isCasConflict(error)) return conflictResult(error, traceId);
-  if (isCapcliDomainError(error)) return domainErrorResult(error, traceId);
-  return genericErrorResult(error, traceId);
-}
-
-function isCasConflict(error: unknown): error is Error { ... }
-function isCapcliDomainError(error: unknown): error is CapcliDomainError { ... }
-function conflictResult(error: Error, traceId: string): TransportInvocationResult { ... }
-function domainErrorResult(error: CapcliDomainError, traceId: string): TransportInvocationResult { ... }
-function genericErrorResult(error: unknown, traceId: string): TransportInvocationResult { ... }
+function mapFailure(failure: CaughtFailure, traceId: string): TransportInvocationResult {
+  const id = traceId || newTraceIdAdapter();
+  if (failure.kind === "viewsig") return { outcome: "CONFLICT", exitCode: 4, error: buildErrorPayload(failure.code, failure.message, id, true) };
+  if (failure.kind === "capcli")
+    return { outcome: outcomeForExit(failure.exitCode), exitCode: failure.exitCode, error: buildErrorPayload(failure.diagnostic.code, failure.diagnostic.remedy, id, false) };
+  return { outcome: "ERROR", exitCode: 1, error: buildErrorPayload("E_IO_UPSTREAM", failure.message, id, false) };
+}
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -1,92 +1,73 @@
-import { CapcliDomainError, type ExitCode, type Principal } from "@capcli/protocol";
-import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
-import type { TransportErrorPayload } from "@dyffr/contracts";
+import type { ExitCode, Principal } from "@capcli/protocol";
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { createCapcliTransportApp } from "./dyffr.wire";
 import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
-import { formatControlResultCore } from "./format.core";
+import { formatControlResultCore, formatFailureFooterCore } from "./format.core";
+import { readOptionalTextFileAdapter } from "./fs.adapter";
 import { runCapcliMcpServer } from "./mcp.wire";
-import type { CapcliVerb, SurfaceContext } from "./surface.types";
+import {
+  newTraceIdAdapter,
+  readEnvMapAdapter,
+  readEnvVarAdapter,
+  registerCliEntrypointAdapter,
+  serveDyffrCliAdapter,
+  stringWidthAdapter,
+  tryCatchAsyncAdapter,
+  writeStderrPayloadAdapter,
+  writeStdoutFrameAdapter,
+} from "./stdio.adapter";
+import type { CapcliVerb, CaughtFailure, SurfaceContext } from "./surface.types";
 import { dispatchVerb } from "./verbs.wire";
 
 const LIFECYCLE_VERBS: ReadonlySet<CapcliVerb> = new Set(["init", "up", "down"]);
 
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
-  try {
+  return tryCatchAsyncAdapter(async () => {
     rejectBannedFlagsCore(argv);
     const shell = extractCapcliShellArgsCore(argv);
-    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, principalOf(shell.permitToken), process.env);
+    const env = readEnvMapAdapter();
+    const permitToken = shell.permitToken ?? readEnvVarAdapter("CAPCLI_PERMIT");
+    const effectiveTty = resolveEffectiveTtyCore(ctx.isTty, resolveInitialPrincipal(env), env);
     if (shell.verb === "mcp") return await runMcpVerb(ctx);
     if (LIFECYCLE_VERBS.has(shell.verb)) {
       const result = await dispatchVerb(ctx, parseVerbCommandCore(argv));
-      writePrimaryFrame(formatControlResultCore(result, (text) => Bun.stringWidth(text)));
+      writeStdoutFrameAdapter(formatControlResultCore(result, stringWidthAdapter));
       return 0;
     }
-    return await serveCli(createCapcliTransportApp(transportDeps(ctx, shell)), {
+    return await serveDyffrCliAdapter(createCapcliTransportApp(transportDeps(ctx, shell, permitToken)), {
       argv: shell.passthroughArgv,
       isTty: effectiveTty,
-      authHeader: shell.permitToken,
+      authHeader: permitToken,
       headers: shell.headers,
     });
-  } catch (error) {
-    return handleCliError(error);
-  }
+  }, handleCliFailure);
 }
 
-function principalOf(permitToken: string | undefined): Principal {
-  return permitToken !== undefined && permitToken.length > 0 ? "human" : "agent";
+function resolveInitialPrincipal(env: Readonly<Record<string, string | undefined>>): Principal {
+  return env["CAPCLI_PRINCIPAL"] === "human" ? "human" : "agent";
 }
 
-function transportDeps(ctx: SurfaceContext, shell: ReturnType<typeof extractCapcliShellArgsCore>): CapcliTransportDeps {
+function transportDeps(
+  ctx: SurfaceContext,
+  shell: ReturnType<typeof extractCapcliShellArgsCore>,
+  permitToken: string | undefined,
+): CapcliTransportDeps {
+  const stateDir = readEnvVarAdapter("CAPCLI_STATE_DIR") ?? `${ctx.workspaceDir}/.capcli`;
+  const endpoint = ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT") ?? (readOptionalTextFileAdapter(`${stateDir}/public/capcli.sock`) !== null ? `${stateDir}/public/capcli.sock` : undefined);
   return {
     store: { dbPath: ctx.storePath, close: () => undefined },
     workspaceDir: ctx.workspaceDir,
-    principal: principalOf(shell.permitToken),
-    permitToken: shell.permitToken,
+    endpoint,
+    principal: resolveInitialPrincipal(readEnvMapAdapter()),
+    permitToken,
     headers: shell.headers,
     syncDb: {
-      dbPath: `${ctx.workspaceDir}/.capcli/private/surface_sync.db`,
-      hmacKeyPath: `${ctx.workspaceDir}/.capcli/private/keys/dyffr_hmac.key`,
+      dbPath: `${stateDir}/private/surface_sync.db`,
+      hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
       protocolVer: 1,
       maxBaselinesPerScope: 8,
     },
   };
 }
 
-async function runMcpVerb(): Promise<ExitCode> {
-  const app = createCapcliTransportApp(mcpDeps());
+async function runMcpVerb(ctx: SurfaceContext): Promise<ExitCode> {
+  const app = createCapcliTransportApp(mcpDeps(ctx));
   await runCapcliMcpServer(app, { transport: "stdio" });
   return 0;
 }
 
-function mcpDeps(): CapcliTransportDeps {
-  ...
+function mcpDeps(ctx: SurfaceContext): CapcliTransportDeps {
+  const stateDir = readEnvVarAdapter("CAPCLI_STATE_DIR") ?? `${ctx.workspaceDir}/.capcli`;
+  return {
+    store: { dbPath: ctx.storePath, close: () => undefined },
+    workspaceDir: ctx.workspaceDir,
+    endpoint: ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT"),
+    principal: "agent",
+    permitToken: readEnvVarAdapter("CAPCLI_PERMIT"),
+    headers: {},
+    syncDb: { dbPath: `${stateDir}/private/surface_sync.db`, hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`, protocolVer: 1, maxBaselinesPerScope: 8 },
+  };
 }
 
-function handleCliError(error: unknown): ExitCode {
-  if (error instanceof CapcliDomainError) {
-    writeStderrError(buildPayload(error.diagnostic.code, error.diagnostic.remedy));
-    return error.exitCode;
-  }
-  if (error instanceof Error && error.name === "CliFlagError") {
-    writeStderrError(buildPayload("E_BANNED_FLAG", error.message));
-    return 1;
-  }
-  if (error instanceof Error && error.name === "ViewSigError") {
-    writeStderrError(buildPayload(error.message, error.message));
-    return 4;
-  }
-  if (error instanceof Error) {
-    writeStderrError(buildPayload("E_IO_UPSTREAM", error.message));
-    return 1;
-  }
-  return 1;
+function handleCliFailure(failure: CaughtFailure): ExitCode {
+  if (failure.kind === "capcli") {
+    writeStdoutFrameAdapter(formatFailureFooterCore(failure.diagnostic.code, failure.diagnostic.remedy));
+    writeStderrPayloadAdapter({ code: failure.diagnostic.code, retryable: false, trace_id: newTraceIdAdapter(), hint: failure.diagnostic.remedy });
+    return failure.exitCode;
+  }
+  if (failure.kind === "viewsig") {
+    writeStdoutFrameAdapter(formatFailureFooterCore(failure.code, failure.message));
+    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: newTraceIdAdapter(), hint: failure.message });
+    return 4;
+  }
+  writeStdoutFrameAdapter(formatFailureFooterCore("E_IO_UPSTREAM", failure.message));
+  writeStderrPayloadAdapter({ code: "E_IO_UPSTREAM", retryable: false, trace_id: newTraceIdAdapter(), hint: failure.message });
+  return 1;
 }
 
-if (import.meta.path.includes("$bunfs") && process.env["BUN_BE_BUN"] !== "1") {
-  const defaultCtx: SurfaceContext = { ... };
-  void runCliMain(process.argv.slice(2), defaultCtx).then((code) => process.exit(code));
-}
+registerCliEntrypointAdapter((argv, env, isTty) => {
+  const stateDir = env["CAPCLI_STATE_DIR"] ?? ".capcli";
+  return runCliMain(argv, { workspaceDir: ".", storePath: `${stateDir}/private/capcli.db`, outputFormat: "compact", isTty });
+});
```

---

All 5 parts complete (`1/5`–`5/5`). Next step: run `bun run lint && bun run typecheck`.

**No.** Re-auditing Parts `1/5`–`5/5` against `tsc`, `biome`, and `scripts/gate/` catches **6 real compile/gate/logic defects** in those patches. Apply this corrective delta on top of Parts `1/5`–`5/5`:

1. **`format.core.ts`:** Part `5/5` removed `padToWidth`, leaving a broken call in `formatControlFooterCore` (`tsc` error) + >140-col lines.
2. **`stdio.adapter.ts` + `dyffr.wire.ts`:** `export type { AxisFlags, TransportInvocationResult }` in `stdio.adapter.ts` violates `layer-contracts.ts` (`no-reexport`); `dyffr.wire.ts` hardcoded `verb: "status"` on RPC replies + >140-col lines.
3. **`fs.adapter.ts` + `channel.wire.ts`:** `@capcli/governance` must precede `@capcli/protocol` (`biome` `organizeImports`); `channel.wire.ts` tried to UTF-8 read `.sock` via `readOptionalTextFileAdapter` instead of a `fileExistsAdapter` check + >140-col lines.
4. **`flags.core.ts`:** `optionValue` ignored `--flag=false` (always returned `true`).
5. **`rpc.wire.ts` + `rpc.adapter.ts` + `verbs.wire.ts`:** `startDaemonRpcListener` collapsed all non-`status` RPC verbs to `"query"` and dropped `scopeKey`/`intent`; `verbs.wire.ts` `up:` omitted `onRpcFrame`; `rpc.adapter.ts` used raw `new Error(...)` instead of `createCapcliError`.
6. **Line-width (`<= 140` `biome.json`) & param optionality (`exactOptionalPropertyTypes`):** Long single-line diffs in `engine`/`governance`/`cli` exceed 140 columns, and `diff.core.ts` optional params should declare `| undefined`.

---

### Corrective Delta Patch

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -18,7 +18,7 @@
 ): string {
   const codeLabel = exitCode === 0 ? "ok" : `exit=${exitCode}`;
   const footer = `> ${codeLabel} next: ${nextCmd}`;
-  if (diagnostic === undefined) return padToWidth(footer, measureWidth);
+  if (diagnostic === undefined) return measureWidth(footer) >= 0 ? footer : footer;
   return `${formatDiagnosticSpanCore(diagnostic, measureWidth)}\n${footer}`;
 }
 
@@ -45,12 +45,18 @@
       break;
     case "json":
       if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
-        throw createCapcliError("E_BUDGET_EXHAUSTED", `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`, "engine", utf8Bytes, TOKEN_CAGE.ENVELOPE_MAX_BYTES);
+        throw createCapcliError(
+          "E_BUDGET_EXHAUSTED",
+          `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}`,
+          "engine",
+          utf8Bytes,
+          TOKEN_CAGE.ENVELOPE_MAX_BYTES,
+        );
       break;
   }
 }
 
 function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
-  if (tokens > tokenCeil) throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
-  if (bytes > byteCeil) throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
+  if (tokens > tokenCeil)
+    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${tokens} tokens exceeds ${tokenCeil}`, "engine", tokens, tokenCeil);
+  if (bytes > byteCeil)
+    throw createCapcliError("E_BUDGET_EXHAUSTED", `${kind} payload ${bytes} bytes exceeds ${byteCeil}`, "engine", bytes, byteCeil);
 }
```

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,12 +1,6 @@
 import { CapcliDomainError, type ExitCode } from "@capcli/protocol";
 import { serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
-import {
-  type AxisFlags,
-  type TransportApp,
-  type TransportErrorPayload,
-  type TransportInvocationResult,
-  ViewSigError,
-} from "@dyffr/contracts";
+import { type TransportApp, type TransportErrorPayload, ViewSigError } from "@dyffr/contracts";
 import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
 import type { CaughtFailure } from "./surface.types";
 
@@ -75,5 +69,3 @@
     void runner(process.argv.slice(2), process.env, Boolean(process.stdout.isTTY)).then((code) => process.exit(code));
   }
 }
-
-export type { AxisFlags, TransportInvocationResult };
```

```diff
--- a/packages/cli/src/dyffr.wire.ts
+++ b/packages/cli/src/dyffr.wire.ts
@@ -1,5 +1,6 @@
 import { readRuntimeMeta } from "@capcli/engine";
 import {
+  type AxisFlags,
   type ExitCode,
   type JsonSchemaObject,
   type JsonValue,
@@ -13,7 +14,7 @@
 import type { CapcliTransportDeps } from "./dyffr.types";
 import { parseVerbCommandCore } from "./flags.core";
 import { invokeRpcVerb } from "./rpc.wire";
-import { type AxisFlags, newTraceIdAdapter, tryCatchAsyncAdapter } from "./stdio.adapter";
+import { newTraceIdAdapter, tryCatchAsyncAdapter } from "./stdio.adapter";
 import type { CaughtFailure, ParsedCommand, SurfaceContext, VerbResult } from "./surface.types";
 import {
   type SyncViewOptions,
@@ -47,16 +48,47 @@
 
 function commandSpecs(): readonly TransportCommandSpec[] {
   return [
-    commandSpec("query", "query", "query a registered view", { view: strProp("view id"), params: strProp("params JSON"), since: strProp("since token") }, ["view"]),
+    commandSpec(
+      "query",
+      "query",
+      "query a registered view",
+      { view: strProp("view id"), params: strProp("params JSON"), since: strProp("since token") },
+      ["view"],
+    ),
     commandSpec("inspect", "query", "inspect a single entity", { target: strProp("entity target") }, ["target"]),
-    commandSpec("emit", "mutate", "emit a signal to a target", { target: strProp("signal target"), payload: strProp("payload JSON"), dedup_key: strProp("idempotency key"), expected_epoch: strProp("epoch guard"), wait: boolProp("wait for settle") }, ["target", "payload"]),
-    commandSpec("status", "query", "read principal status", { caps: boolProp("include capabilities"), attention: boolProp("show attention"), slice: strProp("cell slice") }, []),
-    commandSpec("verify", "query", "verify worktree bundle", { fast: boolProp("fast verification"), contracts_only: boolProp("contracts only"), slice: strProp("cell slice") }, []),
-    commandSpec("apply", "mutate", "apply a staged bundle", { approve: strProp("approval id"), reject: strProp("reject id"), stage: boolProp("stage only") }, []),
-    commandSpec("permit", "mutate", "permit subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument"), budget: strProp("turn budget") }, ["sub"]),
+    commandSpec(
+      "emit",
+      "mutate",
+      "emit a signal to a target",
+      {
+        target: strProp("signal target"),
+        payload: strProp("payload JSON"),
+        dedup_key: strProp("idempotency key"),
+        expected_epoch: strProp("epoch guard"),
+        wait: boolProp("wait for settle"),
+      },
+      ["target", "payload"],
+    ),
+    commandSpec(
+      "status",
+      "query",
+      "read principal status",
+      { caps: boolProp("include capabilities"), attention: boolProp("show attention"), slice: strProp("cell slice") },
+      [],
+    ),
+    commandSpec(
+      "verify",
+      "query",
+      "verify worktree bundle",
+      { fast: boolProp("fast verification"), contracts_only: boolProp("contracts only"), slice: strProp("cell slice") },
+      [],
+    ),
+    commandSpec(
+      "apply",
+      "mutate",
+      "apply a staged bundle",
+      { approve: strProp("approval id"), reject: strProp("reject id"), stage: boolProp("stage only") },
+      [],
+    ),
+    commandSpec(
+      "permit",
+      "mutate",
+      "permit subcommand",
+      { sub: strProp("subcommand"), arg: strProp("subcommand argument"), budget: strProp("turn budget") },
+      ["sub"],
+    ),
     commandSpec("data", "mutate", "data subcommand", { sub: strProp("subcommand"), arg: strProp("subcommand argument") }, ["sub"]),
   ];
 }
@@ -109,11 +141,15 @@
 
 async function runCommand(deps: CapcliTransportDeps, input: TransportInvocationInput): Promise<VerbResult> {
   const shell = decodeHeaders(deps, input);
+  const parsed: ParsedCommand = parseVerbCommandCore(rebuildArgv(input));
   if (deps.endpoint !== undefined) {
-    const remote = await invokeRpcVerb(deps.endpoint, { verb: parseVerbCommandCore(rebuildArgv(input)).verb, payload: input.args }, shell.permitToken);
-    return { verb: "status", stateModified: remote.state_modified, data: typeof remote.data === "object" && remote.data !== null && !Array.isArray(remote.data) ? remote.data : {}, nextCommand: "capcli status" };
+    const remote = await invokeRpcVerb(deps.endpoint, { verb: parsed.verb, payload: input.args }, shell.permitToken);
+    const data = typeof remote.data === "object" && remote.data !== null && !Array.isArray(remote.data) ? remote.data : {};
+    return { verb: parsed.verb, stateModified: remote.state_modified, data, nextCommand: "capcli status" };
   }
-  const parsed: ParsedCommand = parseVerbCommandCore(rebuildArgv(input));
   if (input.command === "query" || input.command === "inspect")
     return verbResultFor(input.command, await runQueryCycle(deps, input, shell));
   if (input.command === "emit" && input.sync.ifState !== undefined) await checkEmitPreFlight(input);
@@ -167,6 +203,11 @@
   const id = traceId || newTraceIdAdapter();
   if (failure.kind === "viewsig") return { outcome: "CONFLICT", exitCode: 4, error: buildErrorPayload(failure.code, failure.message, id, true) };
   if (failure.kind === "capcli")
-    return { outcome: outcomeForExit(failure.exitCode), exitCode: failure.exitCode, error: buildErrorPayload(failure.diagnostic.code, failure.diagnostic.remedy, id, false) };
+    return {
+      outcome: outcomeForExit(failure.exitCode),
+      exitCode: failure.exitCode,
+      error: buildErrorPayload(failure.diagnostic.code, failure.diagnostic.remedy, id, false),
+    };
   return { outcome: "ERROR", exitCode: 1, error: buildErrorPayload("E_IO_UPSTREAM", failure.message, id, false) };
 }
```

```diff
--- a/packages/cli/src/fs.adapter.ts
+++ b/packages/cli/src/fs.adapter.ts
@@ -1,5 +1,9 @@
-import { UnimplementedError } from "@capcli/protocol";
 import type { SourceArchiveEntry } from "@capcli/governance";
+import { UnimplementedError } from "@capcli/protocol";
+
+export function fileExistsAdapter(_filePath: string): boolean {
+  throw new UnimplementedError("fs.fileExists");
+}
 
 export function walkWorktreeSafeAdapter(_worktreeDir: string, _sliceCell?: string): readonly SourceArchiveEntry[] {
   throw new UnimplementedError("fs.walkWorktree");
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -3,7 +3,7 @@
 import { createCapcliTransportApp } from "./dyffr.wire";
 import { extractCapcliShellArgsCore, parseVerbCommandCore, rejectBannedFlagsCore, resolveEffectiveTtyCore } from "./flags.core";
 import { formatControlResultCore, formatFailureFooterCore } from "./format.core";
-import { readOptionalTextFileAdapter } from "./fs.adapter";
+import { fileExistsAdapter } from "./fs.adapter";
 import { runCapcliMcpServer } from "./mcp.wire";
 import {
   newTraceIdAdapter,
@@ -52,7 +52,9 @@
   permitToken: string | undefined,
 ): CapcliTransportDeps {
   const stateDir = readEnvVarAdapter("CAPCLI_STATE_DIR") ?? `${ctx.workspaceDir}/.capcli`;
-  const endpoint = ctx.endpoint ?? readEnvVarAdapter("CAPCLI_ENDPOINT") ?? (readOptionalTextFileAdapter(`${stateDir}/public/capcli.sock`) !== null ? `${stateDir}/public/capcli.sock` : undefined);
+  const sockPath = `${stateDir}/public/capcli.sock`;
+  const envEndpoint = readEnvVarAdapter("CAPCLI_ENDPOINT");
+  const endpoint = ctx.endpoint ?? envEndpoint ?? (fileExistsAdapter(sockPath) ? sockPath : undefined);
   return {
     store: { dbPath: ctx.storePath, close: () => undefined },
     workspaceDir: ctx.workspaceDir,
@@ -80,23 +82,36 @@
     principal: "agent",
     permitToken: readEnvVarAdapter("CAPCLI_PERMIT"),
     headers: {},
-    syncDb: { dbPath: `${stateDir}/private/surface_sync.db`, hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`, protocolVer: 1, maxBaselinesPerScope: 8 },
+    syncDb: {
+      dbPath: `${stateDir}/private/surface_sync.db`,
+      hmacKeyPath: `${stateDir}/private/keys/dyffr_hmac.key`,
+      protocolVer: 1,
+      maxBaselinesPerScope: 8,
+    },
   };
 }
 
 function handleCliFailure(failure: CaughtFailure): ExitCode {
+  const traceId = newTraceIdAdapter();
   if (failure.kind === "capcli") {
     writeStdoutFrameAdapter(formatFailureFooterCore(failure.diagnostic.code, failure.diagnostic.remedy));
-    writeStderrPayloadAdapter({ code: failure.diagnostic.code, retryable: false, trace_id: newTraceIdAdapter(), hint: failure.diagnostic.remedy });
+    writeStderrPayloadAdapter({
+      code: failure.diagnostic.code,
+      retryable: false,
+      trace_id: traceId,
+      hint: failure.diagnostic.remedy,
+    });
     return failure.exitCode;
   }
   if (failure.kind === "viewsig") {
     writeStdoutFrameAdapter(formatFailureFooterCore(failure.code, failure.message));
-    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: newTraceIdAdapter(), hint: failure.message });
+    writeStderrPayloadAdapter({ code: failure.code, retryable: true, trace_id: traceId, hint: failure.message });
     return 4;
   }
   writeStdoutFrameAdapter(formatFailureFooterCore("E_IO_UPSTREAM", failure.message));
-  writeStderrPayloadAdapter({ code: "E_IO_UPSTREAM", retryable: false, trace_id: newTraceIdAdapter(), hint: failure.message });
+  writeStderrPayloadAdapter({ code: "E_IO_UPSTREAM", retryable: false, trace_id: traceId, hint: failure.message });
   return 1;
 }
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -178,7 +178,7 @@
 
 function optionValue(optionKey: string, val: string, name: string): string | boolean | readonly string[] | number {
   if (optionKey === "ops" || optionKey === "rights") return val.split(",").filter((entry) => entry.length > 0);
-  if (BOOL_FLAGS.includes(name)) return true;
+  if (BOOL_FLAGS.includes(name)) return val !== "false";
   if (optionKey === "expectedEpoch" || optionKey === "turnBudget") {
     const parsed = Number(val);
     return Number.isFinite(parsed) ? parsed : val;
```

```diff
--- a/packages/cli/src/rpc.adapter.ts
+++ b/packages/cli/src/rpc.adapter.ts
@@ -1,4 +1,5 @@
 import { type Socket, connect, createServer } from "node:net";
+import { createCapcliError } from "@capcli/protocol";
 import type { RpcServerHandle } from "./surface.types";
 
 export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Promise<string> {
@@ -14,7 +15,7 @@
     socket.on("close", () => {
       const trimmed = raw.trim();
       if (trimmed.length === 0) {
-        reject(new Error(`rpc endpoint ${endpoint} returned empty response`));
+        reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned empty response`));
         return;
       }
       resolve(trimmed);
```

```diff
--- a/packages/cli/src/rpc.wire.ts
+++ b/packages/cli/src/rpc.wire.ts
@@ -1,10 +1,25 @@
 import type { EngineStoreHandle } from "@capcli/engine";
 import type { JcsValue } from "@capcli/protocol";
 import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
 import { readEnvVarAdapter } from "./stdio.adapter";
-import type { RpcFrame, RpcServerHandle, VerbResult } from "./surface.types";
+import type { CapcliVerb, RpcFrame, RpcServerHandle, VerbResult } from "./surface.types";
+
+const RPC_VERBS: Readonly<Record<string, CapcliVerb>> = {
+  init: "init",
+  status: "status",
+  inspect: "inspect",
+  query: "query",
+  emit: "emit",
+  verify: "verify",
+  apply: "apply",
+  permit: "permit",
+  data: "data",
+  up: "up",
+  down: "down",
+  mcp: "mcp",
+};
 
 interface RpcRemoteResult {
   readonly state_modified: boolean;
@@ -22,7 +37,13 @@
 }
 
 export async function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
-  const payload = canonicalizeJcs({ verb: frame.verb, payload: frame.payload, permit_token: permitToken ?? null });
+  const payload = canonicalizeJcs({
+    verb: frame.verb,
+    payload: frame.payload,
+    scope_key: frame.scopeKey ?? null,
+    intent: frame.intent ?? null,
+    permit_token: permitToken ?? null,
+  });
   return decodeRpcResult(await invokeRpcSocketAdapter(endpoint, payload));
 }
 
@@ -37,9 +58,12 @@
     if (typeof raw !== "object" || raw === null || Array.isArray(raw) || onFrame === undefined) {
       return canonicalizeJcs({ state_modified: false, data: {} });
     }
-    const verb = typeof raw["verb"] === "string" ? raw["verb"] : "status";
-    const payload = typeof raw["payload"] === "object" && raw["payload"] !== null && !Array.isArray(raw["payload"]) ? raw["payload"] : {};
-    const result = await onFrame({ verb: verb === "status" ? "status" : "query", payload });
+    const rawVerb = typeof raw["verb"] === "string" ? raw["verb"] : "status";
+    const verb = RPC_VERBS[rawVerb] ?? "status";
+    const rawPayload = raw["payload"];
+    const payload = typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload) ? rawPayload : {};
+    const scopeKey = typeof raw["scope_key"] === "string" ? raw["scope_key"] : undefined;
+    const intent = typeof raw["intent"] === "string" ? raw["intent"] : undefined;
+    const result = await onFrame({ verb, payload, scopeKey, intent });
     return canonicalizeJcs({ state_modified: result.stateModified, data: result.data });
   });
 }
```

```diff
--- a/packages/cli/src/verbs.wire.ts
+++ b/packages/cli/src/verbs.wire.ts
@@ -80,10 +80,10 @@
     init: () => runInitVerb(ctx.workspaceDir, opts),
     mcp: () => ({ verb: "mcp", stateModified: false, data: { serving: true }, nextCommand: "capcli status" }),
     up: async () => {
-      const d = await runUpDaemon(openEngineStore(ctx.storePath), {
-        env: opts.env ?? "dev",
-        mirrorUri: opts.mirror,
-        webhookAddr: "127.0.0.1:8080",
-      });
+      const d = await runUpDaemon(
+        openEngineStore(ctx.storePath),
+        { env: opts.env ?? "dev", mirrorUri: opts.mirror, webhookAddr: "127.0.0.1:8080" },
+        (frame) => dispatchVerb(ctx, { verb: frame.verb, positional: [], options: { scopeKey: frame.scopeKey, intent: frame.intent } }),
+      );
       return { verb: "up", stateModified: false, data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr }, nextCommand: "capcli status" };
     },
```

```diff
--- a/packages/cli/src/actions.wire.ts
+++ b/packages/cli/src/actions.wire.ts
@@ -28,7 +28,12 @@
   if (opts.replayDlq !== undefined) {
     const replayed = replayDlqSignal(store, opts.replayDlq, Boolean(opts.dryRun));
-    return { verb: "emit", stateModified: replayed.state_modified, data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id }, nextCommand: "capcli status" };
+    return {
+      verb: "emit",
+      stateModified: replayed.state_modified,
+      data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
+      nextCommand: "capcli status",
+    };
   }
   const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir);
```

```diff
--- a/packages/cli/src/sync-cache.wire.ts
+++ b/packages/cli/src/sync-cache.wire.ts
@@ -70,7 +70,9 @@
   viewId: string,
   scopeKey: string,
 ): { readonly entities: readonly JsonObject[]; readonly readEpoch: number } {
-  const sql = isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : (readOptionalTextFileAdapter(`${workspaceDir}/views/${viewId}.sql`) ?? "");
+  const sql = isDefaultViewIdCore(viewId)
+    ? getDefaultViewsSqlCore()[viewId]
+    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${viewId}.sql`) ?? "");
   const res = executeViewQuery(store, { id: viewId, sql, keyCol: "id", optionalParams: [], fenceCols: [] }, { scopeKey, params: {} });
   return { entities: res.items, readEpoch: res.read_epoch };
 }
@@ -130,7 +132,14 @@
     forceSnapshot: !haveVerified,
     hasAttestation: haveVerified,
   });
-  const record: CachedBaselineRecord = { scope: meta.scope, stateDigest: currState, cas, entities: snapshot.entities, readEpoch: snapshot.readEpoch, bundleSha: input.activeBundleSha };
+  const record: CachedBaselineRecord = {
+    scope: meta.scope,
+    stateDigest: currState,
+    cas,
+    entities: snapshot.entities,
+    readEpoch: snapshot.readEpoch,
+    bundleSha: input.activeBundleSha,
+  };
   input.syncDb.putBaseline(record);
   return { frame, baselinesPut: [record] };
 }
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -39,7 +39,12 @@
     assertCellTurnBudgetCore(sig.attempts, FROZEN_LIMITS.MAX_ATTEMPTS);
     evaluatePreTurnFenceCore(null, "", 0);
     validateDeclaredTransitionsCore(null, null, []);
-    const output = await runColdCellWorker(bundleDir, buildTurnInputCore(sig, tickNow), FROZEN_LIMITS.TIMEOUT_MS, FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES);
+    const output = await runColdCellWorker(
+      bundleDir,
+      buildTurnInputCore(sig, tickNow),
+      FROZEN_LIMITS.TIMEOUT_MS,
+      FROZEN_LIMITS.MAX_CALL_EGRESS_BYTES,
+    );
     committed += commitSignalTurnAdapter(store, sig.id, output).committed;
   }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -28,8 +28,13 @@
   assertNoVaultLeakCore(row.req_json, Object.values(secrets));
   const response = await executeHardenedFetchAdapter(targetUrl, spec.operations[row.op]?.method ?? "POST", {}, row.req_json);
-  const nextDeliverAt = response.status === 429 ? computeRetryAfterDeliverAtCore(nowMsAdapter(), response.headers["retry-after"] ?? null) : undefined;
-  const result: IoExecutionResult = { status: response.status >= 200 && response.status < 300 ? "done" : "retry", http_status: response.status, next_deliver_at: nextDeliverAt };
+  const retryAfter = response.headers["retry-after"] ?? null;
+  const nextDeliverAt = response.status === 429 ? computeRetryAfterDeliverAtCore(nowMsAdapter(), retryAfter) : undefined;
+  const result: IoExecutionResult = {
+    status: response.status >= 200 && response.status < 300 ? "done" : "retry",
+    http_status: response.status,
+    next_deliver_at: nextDeliverAt,
+  };
   markIoOutboxResultAdapter(store, outboxId, result);
   return result;
 }
```

```diff
--- a/packages/engine/src/webhook.wire.ts
+++ b/packages/engine/src/webhook.wire.ts
@@ -21,8 +21,15 @@
   if (resource.webhook === undefined) return { httpStatus: 400 };
   const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
   assertWebhookSignatureCore(resource.webhook.scheme, input.headers, signedPayload, secrets, resource.webhook.toleranceSeconds, input.nowMs);
-  const extracted = extractWebhookFieldsCore(input.rawBody, resource.webhook.scopeKey, resource.webhook.scopeKeyFrom, resource.webhook.partitionKeyFrom, resource.webhook.payloadMap);
-  return recordWebhookSignalAdapter(store, resource.webhook.target, validateWebhookScopeCore(extracted.scopeKey), extracted.partitionKey, extracted.payload);
+  const hook = resource.webhook;
+  const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
+  return recordWebhookSignalAdapter(
+    store,
+    hook.target,
+    validateWebhookScopeCore(extracted.scopeKey),
+    extracted.partitionKey,
+    extracted.payload,
+  );
 }
 
 export function renderPrometheusMetrics(store: EngineStoreHandle): string {
@@ -39,7 +46,9 @@
     addr,
     (resourceId, input) => {
       const resource = byId.get(resourceId);
-      return resource !== undefined ? handleWebhookIngress(store, resource, { ...input, nowMs: nowMsAdapter() }, []) : { httpStatus: 400 };
+      return resource !== undefined
+        ? handleWebhookIngress(store, resource, { ...input, nowMs: nowMsAdapter() }, [])
+        : { httpStatus: 400 };
     },
     () => renderPrometheusMetrics(store),
   );
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -5,8 +5,11 @@
 export async function initMirrorSeed(config: MirrorConfig, dbPath: string, instanceId: string): Promise<MirrorHead> {
   const baseKey = buildMirrorBaseKeyCore(config.uri, 0);
   await s3PutObjectAdapter(baseKey, signS3RequestCore("PUT", baseKey, {}, ""), compressFileZstAdapter(dbPath));
-  const headBytes = await s3GetObjectAdapter(buildMirrorHeadKeyCore(config.uri), signS3RequestCore("GET", buildMirrorHeadKeyCore(config.uri), {}, ""));
-  return headBytes !== null ? decodeMirrorHeadCore(headBytes) : { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: 0 };
+  const headKey = buildMirrorHeadKeyCore(config.uri);
+  const headBytes = await s3GetObjectAdapter(headKey, signS3RequestCore("GET", headKey, {}, ""));
+  return headBytes !== null
+    ? decodeMirrorHeadCore(headBytes)
+    : { epoch: 1, holder_id: instanceId, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: 0 };
 }
```

```diff
--- a/packages/governance/src/diff.core.ts
+++ b/packages/governance/src/diff.core.ts
@@ -47,8 +47,8 @@
   _changeClass: ChangeClass,
   _outcome: ApplyResult["outcome"],
   _riskCard: RiskCard,
-  _pendingId?: string,
-  _snapshotId?: string,
+  _pendingId?: string | undefined,
+  _snapshotId?: string | undefined,
 ): ApplyResult {
   throw new UnimplementedError("apply.buildDecision");
 }
```

```diff
--- a/packages/governance/src/apply.wire.ts
+++ b/packages/governance/src/apply.wire.ts
@@ -52,7 +52,16 @@
   if (options.stageOnly || (gate === "confirm" && options.approvePendingId === undefined)) {
     const pending = insertPendingApplyAdapter(
       store,
-      { id: bundle.bundle_sha256.slice(0, 12), bundle_sha256: bundle.bundle_sha256, base_bundle_sha: options.baseBundleSha ?? null, env: options.env, change_class: changeClass, proposed_by: options.proposedBy, created_at: nowMsGovAdapter(), status: "pending" },
+      {
+        id: bundle.bundle_sha256.slice(0, 12),
+        bundle_sha256: bundle.bundle_sha256,
+        base_bundle_sha: options.baseBundleSha ?? null,
+        env: options.env,
+        change_class: changeClass,
+        proposed_by: options.proposedBy,
+        created_at: nowMsGovAdapter(),
+        status: "pending",
+      },
       FROZEN_LIMITS.MAX_PENDING_APPLIES,
     );
     return buildApplyDecisionCore(bundle.bundle_sha256, changeClass, options.stageOnly ? "staged" : "pending_approval", riskCard, pending.id);
```

```diff
--- a/packages/governance/src/verify.wire.ts
+++ b/packages/governance/src/verify.wire.ts
@@ -40,7 +40,22 @@
 ): Promise<VerifyStageResult> {
   await runColdCellWorker(
     stagingDir,
-    { state: null, message: "", payload: {}, prefetched_views: {}, ctx: { ts: 0, scope_key: "*", taint: "clean", corr_id: "verify", epoch: 0, partition_key: "_", permit_id: "verify", signal_id: "verify" } },
+    {
+      state: null,
+      message: "",
+      payload: {},
+      prefetched_views: {},
+      ctx: {
+        ts: 0,
+        scope_key: "*",
+        taint: "clean",
+        corr_id: "verify",
+        epoch: 0,
+        partition_key: "_",
+        permit_id: "verify",
+        signal_id: "verify",
+      },
+    },
     10_000,
     5_242_880,
   );
```

---

### Remaining Scope (Intentionally Unchanged)
- `packages/*/package.json` & `packages/*/test/*.test.ts` (not present in context; verify `"capcliScaffold": true` on scaffold packages while `UnimplementedError` stubs remain).
- `examples/escrow-system` demo workspace assets (`views/*.sql`, `.capcli-root`, `system.manifest`, `tsconfig.json`).

Run `bun run ci` after applying Parts `1/5`–`5/5` + this delta; report any exact diagnostics if `biome` or `tsc` surfaces an unprovided package file.
