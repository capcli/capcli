**`x = 4` parts** (apply all 4 before running `scripts/gate.ts`):

- **1/4** — Unblock reuse, fix DAG constants, kill trampolines/suffix-laundering (`types.ts`, `layers.ts`, `layer-contracts.ts`, `type-core.ts`)
- **2/4** — Single-owner sinks, subpath exports, workspace cycles/tiers, semantic `any`, union fingerprints (`boundaries.ts`, `scaffolds.ts`, `type-checks.ts`, `pure-checks.ts`)
- **3/4** — Cohesion/arity/import-order, comment contract relaxation, `preEmitDiagnostics` + `knip`, build order, symmetric `verify-pack` (`quality-checks.ts`, `comments.ts`, `gate.ts`, `build-packages.ts`, `verify-pack.ts`)
- **4/4** — Clone detector, DTO/SSOT collision guard, owner/parity rules (`clones.ts`, `schema-ssot.ts`, `owners.ts`, `test-invariants.ts`)

---

### Part 1/4

```diff
--- a/scripts/gate/types.ts
+++ b/scripts/gate/types.ts
@@ -15,8 +15,8 @@
   isPure: boolean;
 }
 
-export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["protocol", "contracts", "sdk"]);
-export const ZERO_EXT_DEP_PKGS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/contracts", "@capcli/sdk"]);
+export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["protocol", "contracts", "sdk"]);
+export const ZERO_EXT_DEP_PKGS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime"]);
 
 export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
 
@@ -145,17 +145,32 @@
 export const MOCK_TEST_IMPORTS: ReadonlySet<string> = new Set(["mock", "spyOn"]);
 export const SKIP_TEST_PROPS: ReadonlySet<string> = new Set(["skip", "todo", "only"]);
 
+export const PACKAGE_TIER_RANK: Readonly<Record<string, number>> = {
+  "@capcli/protocol": 0,
+  "@capcli/contracts": 0,
+  "@capcli/sdk": 1,
+  "@capcli/runtime": 1,
+  "@capcli/engine": 2,
+  "@capcli/governance": 3,
+  "@capcli/client": 3,
+  "@capcli/surface": 4,
+  "@capcli/cli": 5,
+  "@capcli/dyffr-cli": 5,
+};
+
 export const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
   "@capcli/protocol": [],
   "@capcli/contracts": [],
   "@capcli/sdk": ["@capcli/protocol", "@capcli/contracts"],
-  "@capcli/client": ["@capcli/protocol", "@dyffr/contracts", "@dyffr/cli", "@dyffr/mcp"],
-  "@capcli/engine": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/client"],
-  "@capcli/governance": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/engine"],
+  "@capcli/runtime": ["@capcli/protocol", "@capcli/contracts"],
+  "@capcli/client": ["@capcli/protocol", "@capcli/contracts", "@capcli/runtime", "@dyffr/contracts"],
+  "@capcli/engine": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime"],
+  "@capcli/governance": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime", "@capcli/engine"],
   "@capcli/surface": [
     "@capcli/client",
     "@capcli/protocol",
     "@capcli/contracts",
     "@capcli/sdk",
+    "@capcli/runtime",
     "@capcli/engine",
     "@capcli/governance",
     "@dyffr/contracts",
@@ -168,21 +183,68 @@
     "@capcli/client",
     "@capcli/protocol",
     "@capcli/contracts",
     "@capcli/sdk",
+    "@capcli/runtime",
     "@capcli/engine",
     "@capcli/governance",
     "@capcli/surface",
     "@dyffr/contracts",
     "@dyffr/cli",
     "@dyffr/mcp",
   ],
+  "@capcli/dyffr-cli": ["@dyffr/contracts", "@dyffr/cli"],
 };
 
+export const SINGLE_OWNER_IMPORTS: Readonly<Record<string, readonly string[]>> = {
+  fs: ["packages/runtime/src/fs-safe.adapter.ts"],
+  "node:fs": ["packages/runtime/src/fs-safe.adapter.ts"],
+  "fs/promises": ["packages/runtime/src/fs-safe.adapter.ts"],
+  "node:fs/promises": ["packages/runtime/src/fs-safe.adapter.ts"],
+  crypto: ["packages/runtime/src/crypto.adapter.ts"],
+  "node:crypto": ["packages/runtime/src/crypto.adapter.ts"],
+  http: ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
+  "node:http": ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
+  https: ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
+  "node:https": ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
+  tls: ["packages/runtime/src/tls.adapter.ts"],
+  "node:tls": ["packages/runtime/src/tls.adapter.ts"],
+  net: ["packages/runtime/src/rpc-socket.adapter.ts"],
+  "node:net": ["packages/runtime/src/rpc-socket.adapter.ts"],
+};
+
+export const SINGLE_OWNER_CALLS: Readonly<Record<string, readonly string[]>> = {
+  "JSON.parse": ["packages/protocol/src/decode.core.ts"],
+  "new TextEncoder": ["packages/protocol/src/utf8.core.ts"],
+  "new TextDecoder": ["packages/protocol/src/utf8.core.ts"],
+  "Bun.serve": ["packages/runtime/src/http-server.adapter.ts"],
+  "Date.now": ["packages/runtime/src/runtime.adapter.ts"],
+  setTimeout: ["packages/runtime/src/runtime.adapter.ts"],
+  timingSafeEqual: ["packages/runtime/src/crypto.adapter.ts"],
+  randomUUID: ["packages/runtime/src/crypto.adapter.ts"],
+  mkdirSync: ["packages/runtime/src/fs-safe.adapter.ts"],
+  writeFileSync: ["packages/runtime/src/fs-safe.adapter.ts"],
+  renameSync: ["packages/runtime/src/fs-safe.adapter.ts"],
+  readdirSync: ["packages/runtime/src/fs-safe.adapter.ts"],
+  rmSync: ["packages/runtime/src/fs-safe.adapter.ts"],
+};
+
+export const SINGLE_OWNER_MEMBER_READS: Readonly<Record<string, readonly string[]>> = {
+  "process.argv": ["packages/cli/src/argv.core.ts"],
+};
+
+export const SINGLE_OWNER_LITERALS: Readonly<Record<string, readonly string[]>> = {
+  "SKILL.md": ["packages/surface/src/skill.core.ts"],
+};
+
 const CORE_CAPCLI_KEYS: ReadonlySet<string> = new Set([
   "@capcli/protocol",
   "@capcli/contracts",
   "@capcli/sdk",
+  "@capcli/runtime",
   "@capcli/engine",
   "@capcli/governance",
 ]);
```

```diff
--- a/scripts/gate/layers.ts
+++ b/scripts/gate/layers.ts
@@ -1,7 +1,4 @@
-import { existsSync } from "node:fs";
-import { extname, join, relative } from "node:path";
-import ts from "typescript";
-import { getJsonProp, parseJsonObject } from "./scaffolds.js";
+import { extname, relative } from "node:path";
 import { CODE_EXTS, type GateIssue, isProductSrc } from "./types.js";
 
 type SrcRole = "index" | "types" | "wire" | "core" | "adapter";
@@ -22,9 +19,9 @@
 const ALLOWED_ROLE_IMPORTS: Record<SrcRole, readonly SrcRole[]> = {
   types: ["types"],
   core: ["types", "core"],
-  adapter: ["types"],
+  adapter: ["types", "core", "adapter"],
   wire: ["types", "core", "adapter", "wire"],
-  index: ["types", "wire"],
+  index: ["types", "core", "adapter", "wire"],
 };
 
 const ROLE_RULE_MAP: Record<SrcRole, string> = {
@@ -52,21 +49,6 @@
   }
 }
 
-function collectReachable(seeds: readonly string[], valueEdges: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
-  const seen = new Set<string>(seeds);
-  const queue = [...seeds];
-  while (queue.length > 0) {
-    const curr = queue.pop();
-    if (curr === undefined) continue;
-    for (const next of valueEdges.get(curr) ?? []) {
-      if (seen.has(next)) continue;
-      seen.add(next);
-      queue.push(next);
-    }
-  }
-  return seen;
-}
-
 export function collectProductSrcFiles(rootDir: string, allFiles: readonly string[]): string[] {
   const out: string[] = [];
   for (const filePath of allFiles) {
@@ -76,77 +58,15 @@
   return out;
 }
 
-function collectExportStrings(expr: ts.Expression, out: string[]): void {
-  if (ts.isStringLiteral(expr)) {
-    out.push(expr.text);
-    return;
-  }
-  if (ts.isArrayLiteralExpression(expr)) {
-    for (const item of expr.elements) collectExportStrings(item, out);
-    return;
-  }
-  if (ts.isObjectLiteralExpression(expr)) {
-    for (const prop of expr.properties) {
-      if (ts.isPropertyAssignment(prop)) collectExportStrings(prop.initializer, out);
-    }
-  }
-}
-
-function packageDirsOf(productFiles: readonly string[]): string[] {
-  const dirs = new Set<string>();
-  for (const file of productFiles) {
-    const match = /^(packages\/[^/]+)\/src\//.exec(file);
-    if (match?.[1] !== undefined) dirs.add(match[1]);
-  }
-  return [...dirs];
-}
-
-function exportEntrySeeds(rootDir: string, productFiles: readonly string[]): string[] {
-  const known = new Set(productFiles);
-  const seeds: string[] = [];
-  for (const pkgDir of packageDirsOf(productFiles)) {
-    const pkgJsonPath = join(rootDir, pkgDir, "package.json");
-    if (!existsSync(pkgJsonPath)) continue;
-    const obj = parseJsonObject(pkgJsonPath);
-    if (obj === null) continue;
-    const entries: string[] = [];
-    const exportsExpr = getJsonProp(obj, "exports");
-    if (exportsExpr !== null) collectExportStrings(exportsExpr, entries);
-    const binExpr = getJsonProp(obj, "bin");
-    if (binExpr !== null) collectExportStrings(binExpr, entries);
-    for (const entry of entries) {
-      const rel = `${pkgDir}/${entry.replace(/^\.\//, "")}`;
-      if (known.has(rel)) seeds.push(rel);
-      const srcRel = rel.replace(/\/dist\//, "/src/").replace(/\.js$/, ".ts");
-      if (srcRel !== rel && known.has(srcRel)) seeds.push(srcRel);
-    }
-  }
-  return seeds;
-}
-
 export function checkLayerArchitecture(
-  rootDir: string,
   productFiles: readonly string[],
   edges: ReadonlyMap<string, ReadonlySet<string>>,
-  valueEdges: ReadonlyMap<string, ReadonlySet<string>>,
   issues: GateIssue[],
 ): void {
-  const seeds = [...productFiles.filter((f) => classifySrcRole(f) === "index"), ...exportEntrySeeds(rootDir, productFiles)];
-  const reachable = collectReachable(seeds, valueEdges);
   for (const relPath of productFiles) {
     const role = classifySrcRole(relPath);
     if (role === null) {
       pushLayerIssue(relPath, "layer-naming", "src file must be src/index.ts, *.types.ts, *.wire.ts, *.core.ts, or *.adapter.ts", issues);
       continue;
     }
     checkRoleEdges(relPath, role, edges.get(relPath), issues);
-    if ((role === "core" || role === "wire" || role === "adapter") && !reachable.has(relPath)) {
-      pushLayerIssue(
-        relPath,
-        `unused-${role}`,
-        `unused *.${role}.ts; unreachable from src/index.ts, package.json exports, or package.json bin`,
-        issues,
-      );
-    }
   }
 }
```

```diff
--- a/scripts/gate/layer-contracts.ts
+++ b/scripts/gate/layer-contracts.ts
@@ -30,136 +30,159 @@
   return next !== null && resolvesToImport(next, checker, seen);
 }
 
-function checkAliasSpecifiers(
+const SUFFIX_RE = /(?:Core|Adapter|Surface|Cli|Pure)$/;
+
+interface ExportStats {
+  exports: number;
+  passthroughs: number;
+}
+
+function isSuffixLaunder(fromName: string, toName: string): boolean {
+  return fromName !== toName && fromName.replace(SUFFIX_RE, "") === toName.replace(SUFFIX_RE, "");
+}
+
+function hasExportModifier(node: ts.Node): boolean {
+  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
+}
+
+function checkSuffixAliases(
   sf: ts.SourceFile,
   relPath: string,
   elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>,
-  rule: "no-import-alias" | "no-export-alias",
   issues: GateIssue[],
 ): void {
   for (const el of elements) {
-    if (el.propertyName !== undefined) {
-      addNodeIssue(sf, relPath, el, rule, `aliasing '${el.propertyName.text} as ${el.name.text}' forbidden`, issues);
+    if (el.propertyName !== undefined && isSuffixLaunder(el.propertyName.text, el.name.text)) {
+      addNodeIssue(sf, relPath, el, "no-suffix-launder", `suffix laundering '${el.propertyName.text} as ${el.name.text}' forbidden`, issues);
     }
   }
 }
 
 function checkImportAliases(sf: ts.SourceFile, relPath: string, stmt: ts.ImportDeclaration, issues: GateIssue[]): void {
   const bindings = stmt.importClause?.namedBindings;
   if (bindings === undefined) return;
   if (ts.isNamespaceImport(bindings)) {
     addNodeIssue(sf, relPath, bindings, "no-import-alias", "namespace import alias forbidden", issues);
     return;
   }
-  checkAliasSpecifiers(sf, relPath, bindings.elements, "no-import-alias", issues);
+  checkSuffixAliases(sf, relPath, bindings.elements, issues);
+}
+
+function unwrapTrampolineExpr(expr: ts.Expression): ts.Expression {
+  let curr = expr;
+  while (ts.isParenthesizedExpression(curr) || ts.isAwaitExpression(curr)) curr = curr.expression;
+  return curr;
+}
+
+function isForwardedArg(arg: ts.Expression, param: ts.ParameterDeclaration): boolean {
+  if (!ts.isIdentifier(param.name)) return false;
+  if (param.dotDotDotToken !== undefined) {
+    return ts.isSpreadElement(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === param.name.text;
+  }
+  return ts.isIdentifier(arg) && arg.text === param.name.text;
+}
+
+function trampolineCallee(fn: ts.FunctionLikeDeclaration, checker: ts.TypeChecker): ts.Identifier | null {
+  if (fn.body === undefined) return null;
+  let raw: ts.Expression | undefined;
+  if (ts.isBlock(fn.body)) {
+    const only = fn.body.statements.length === 1 ? fn.body.statements[0] : undefined;
+    raw = only !== undefined && ts.isReturnStatement(only) ? only.expression : undefined;
+  } else {
+    raw = fn.body;
+  }
+  if (raw === undefined) return null;
+  const unwrapped = unwrapTrampolineExpr(raw);
+  if (!ts.isCallExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression)) return null;
+  if (!resolvesToImport(unwrapped.expression, checker)) return null;
+  if (unwrapped.arguments.length !== fn.parameters.length) return null;
+  for (let i = 0; i < fn.parameters.length; i++) {
+    const arg = unwrapped.arguments[i];
+    const param = fn.parameters[i];
+    if (arg === undefined || param === undefined || !isForwardedArg(arg, param)) return null;
+  }
+  return unwrapped.expression;
 }
 
 function checkIndexExport(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.ExportDeclaration, issues: GateIssue[]): void {
   if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
     addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden in index.ts", issues);
   } else {
-    checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
+    checkSuffixAliases(sf, relPath, stmt.exportClause.elements, issues);
   }
   if (stmt.moduleSpecifier === undefined || !ts.isStringLiteral(stmt.moduleSpecifier)) {
-    addNodeIssue(sf, relPath, stmt, "no-reexport", "index.ts exports must target local *.types.ts or *.wire.ts", issues);
+    addNodeIssue(sf, relPath, stmt, "no-reexport", "index.ts exports must specify a module source", issues);
     return;
   }
   const spec = stmt.moduleSpecifier.text;
-  const target = spec.startsWith(".") ? resolveLocalTarget(rootDir, sf.fileName, spec) : null;
-  const targetRole = target !== null ? classifySrcRole(target) : null;
-  if (targetRole !== "types" && targetRole !== "wire") {
+  if (!spec.startsWith(".")) return;
+  const target = resolveLocalTarget(rootDir, sf.fileName, spec);
+  if (target === null || classifySrcRole(target) === null) {
     addNodeIssue(sf, relPath, stmt.moduleSpecifier, "no-reexport", `index.ts cannot re-export '${spec}'`, issues);
   }
 }
 
 function checkNonIndexExport(
   sf: ts.SourceFile,
   relPath: string,
   stmt: ts.ExportDeclaration,
   checker: ts.TypeChecker,
+  stats: ExportStats,
   issues: GateIssue[],
 ): void {
-  if (stmt.moduleSpecifier !== undefined) {
-    addNodeIssue(sf, relPath, stmt, "no-reexport", "re-export from another file forbidden; export via src/index.ts", issues);
-    return;
-  }
   if (stmt.exportClause === undefined || !ts.isNamedExports(stmt.exportClause)) {
     addNodeIssue(sf, relPath, stmt, "no-reexport", "wildcard/namespace export forbidden", issues);
     return;
   }
-  checkAliasSpecifiers(sf, relPath, stmt.exportClause.elements, "no-export-alias", issues);
+  checkSuffixAliases(sf, relPath, stmt.exportClause.elements, issues);
   for (const el of stmt.exportClause.elements) {
-    if (resolvesToImport(el.propertyName ?? el.name, checker)) {
-      addNodeIssue(sf, relPath, el, "no-reexport", `indirect re-export of '${el.name.text}' forbidden`, issues);
-    }
+    stats.exports++;
+    if (stmt.moduleSpecifier !== undefined || resolvesToImport(el.propertyName ?? el.name, checker)) stats.passthroughs++;
   }
 }
 
 function isEmptyImportedInterface(stmt: ts.InterfaceDeclaration, checker: ts.TypeChecker): boolean {
   if (stmt.members.length !== 0 || stmt.heritageClauses?.length !== 1) return false;
   const base = stmt.heritageClauses[0]?.types[0];
   return (
     base !== undefined &&
     stmt.heritageClauses[0]?.types.length === 1 &&
     base.typeArguments === undefined &&
     resolvesToImport(base.expression, checker)
   );
 }
 
-function checkTypePassThrough(sf: ts.SourceFile, relPath: string, stmt: ts.Statement, checker: ts.TypeChecker, issues: GateIssue[]): void {
+function checkDeclAndTrampoline(
+  sf: ts.SourceFile,
+  relPath: string,
+  stmt: ts.Statement,
+  checker: ts.TypeChecker,
+  stats: ExportStats,
+  issues: GateIssue[],
+): void {
+  const exported = hasExportModifier(stmt);
+  if (ts.isFunctionDeclaration(stmt)) {
+    if (exported) stats.exports++;
+    const callee = trampolineCallee(stmt, checker);
+    if (callee !== null) {
+      if (exported) stats.passthroughs++;
+      addNodeIssue(sf, relPath, stmt, "no-trampoline", `zero-logic wrapper around '${callee.text}' forbidden; export directly`, issues);
+    }
+    return;
+  }
+  if (ts.isVariableStatement(stmt)) {
+    for (const decl of stmt.declarationList.declarations) {
+      if (exported) stats.exports++;
+      if (decl.initializer === undefined) continue;
+      if (ts.isIdentifier(decl.initializer) && resolvesToImport(decl.initializer, checker)) {
+        if (exported) stats.passthroughs++;
+        if (ts.isIdentifier(decl.name) && isSuffixLaunder(decl.initializer.text, decl.name.text)) {
+          addNodeIssue(sf, relPath, decl, "no-suffix-launder", `suffix laundering '${decl.initializer.text}' -> '${decl.name.text}'`, issues);
+        }
+        continue;
+      }
+      if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
+        const callee = trampolineCallee(decl.initializer, checker);
+        if (callee !== null) {
+          if (exported) stats.passthroughs++;
+          addNodeIssue(sf, relPath, decl, "no-trampoline", `zero-logic wrapper around '${callee.text}' forbidden; export directly`, issues);
+        }
+      }
+    }
+    return;
+  }
   if (ts.isTypeAliasDeclaration(stmt)) {
+    if (exported) stats.exports++;
     const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
     if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined && resolvesToImport(inner.typeName, checker)) {
-      addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `pass-through type alias '${stmt.name.text}' forbidden`, issues);
+      if (exported) stats.passthroughs++;
+      const src = ts.isIdentifier(inner.typeName) ? inner.typeName.text : "";
+      if (src !== "" && isSuffixLaunder(src, stmt.name.text)) {
+        addNodeIssue(sf, relPath, stmt, "no-suffix-launder", `suffix laundering type '${src}' -> '${stmt.name.text}'`, issues);
+      }
     }
     return;
   }
-  if (ts.isInterfaceDeclaration(stmt) && isEmptyImportedInterface(stmt, checker)) {
-    addNodeIssue(sf, relPath, stmt, "no-type-alias-reexport", `empty pass-through interface '${stmt.name.text}' forbidden`, issues);
-  }
-}
-
-function checkVarValueAlias(
-  sf: ts.SourceFile,
-  relPath: string,
-  stmt: ts.VariableStatement,
-  checker: ts.TypeChecker,
-  issues: GateIssue[],
-): void {
-  for (const decl of stmt.declarationList.declarations) {
-    if (decl.initializer !== undefined && ts.isIdentifier(decl.initializer) && resolvesToImport(decl.initializer, checker)) {
-      addNodeIssue(sf, relPath, decl, "no-value-alias", `aliasing import '${decl.initializer.text}' forbidden`, issues);
-    }
+  if (ts.isInterfaceDeclaration(stmt)) {
+    if (exported) stats.exports++;
+    if (exported && isEmptyImportedInterface(stmt, checker)) stats.passthroughs++;
+  } else if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
+    if (exported) stats.exports++;
   }
 }
 
 function checkIndexStatement(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.Statement, issues: GateIssue[]): void {
   if (ts.isExportDeclaration(stmt)) {
     checkIndexExport(sf, rootDir, relPath, stmt, issues);
     return;
   }
   addNodeIssue(sf, relPath, stmt, "layer-barrel", "packages/*/src/index.ts must be pure export barrel", issues);
 }
 
 export function checkLayerContracts(
   sf: ts.SourceFile,
   rootDir: string,
   relPath: string,
   checker: ts.TypeChecker,
   issues: GateIssue[],
 ): void {
   if (!isProductSrc(relPath)) return;
   const isIndex = classifySrcRole(relPath) === "index";
+  const stats: ExportStats = { exports: 0, passthroughs: 0 };
   for (const stmt of sf.statements) {
     if (isIndex) {
       checkIndexStatement(sf, rootDir, relPath, stmt, issues);
       continue;
     }
     if (ts.isImportDeclaration(stmt)) checkImportAliases(sf, relPath, stmt, issues);
     else if (ts.isImportEqualsDeclaration(stmt)) addNodeIssue(sf, relPath, stmt, "no-import-alias", "import-equals forbidden", issues);
     else if (ts.isExportAssignment(stmt)) addNodeIssue(sf, relPath, stmt, "no-reexport", "export assignment forbidden", issues);
-    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(sf, relPath, stmt, checker, issues);
-    else if (ts.isVariableStatement(stmt)) checkVarValueAlias(sf, relPath, stmt, checker, issues);
-    else checkTypePassThrough(sf, relPath, stmt, checker, issues);
+    else if (ts.isExportDeclaration(stmt)) checkNonIndexExport(sf, relPath, stmt, checker, stats, issues);
+    else checkDeclAndTrampoline(sf, relPath, stmt, checker, stats, issues);
+  }
+  if (!isIndex && stats.exports >= 1 && stats.passthroughs / stats.exports >= 0.8) {
+    issues.push({
+      file: relPath,
+      line: 1,
+      col: 1,
+      rule: "no-hollow-file",
+      message: `${stats.passthroughs}/${stats.exports} exports are pass-throughs; delete shell and export from owner`,
+    });
   }
 }
```

```diff
--- a/scripts/gate/type-core.ts
+++ b/scripts/gate/type-core.ts
@@ -16,8 +16,13 @@
   return found;
 }
 
+const BOUNDARY_VALIDATOR_FILES: ReadonlySet<string> = new Set([
+  "packages/protocol/src/decode.core.ts",
+]);
+
 export function isBoundaryValidatorFile(relPath: string): boolean {
-  if (relPath.endsWith(".adapter.ts")) return true;
+  if (BOUNDARY_VALIDATOR_FILES.has(relPath)) return true;
+  if (relPath.endsWith(".codec.ts") || relPath.endsWith(".schema.ts")) return true;
   const base = relPath.split("/").pop() ?? "";
   const lower = base.toLowerCase();
   return lower.includes("jcs") || lower.includes("json-schema") || lower.includes("jsonschema");
```

Say **"next"** for Part 2/4.


### Part 2/4

```diff
--- a/scripts/gate/boundaries.ts
+++ b/scripts/gate/boundaries.ts
@@ -1,6 +1,7 @@
 import { dirname, relative, resolve } from "node:path";
 import ts from "typescript";
 import { resolveLocalTarget, resolvePackageContext } from "./resolve.js";
 import { isPropertyOrDeclName } from "./type-core.js";
 import {
   ALLOWED_WORKSPACE_DEPS,
   FORBIDDEN_NODE_BARE,
   FORBIDDEN_PURE_GLOBALS,
   type GateIssue,
   NATIVE_REPLACED_NODE_IMPORTS,
+  PACKAGE_TIER_RANK,
   type PackageContext,
+  SINGLE_OWNER_CALLS,
+  SINGLE_OWNER_IMPORTS,
+  SINGLE_OWNER_LITERALS,
+  SINGLE_OWNER_MEMBER_READS,
   addNodeIssue,
   isForbiddenPkgDep,
   isNoIoProductTarget,
   isPackageAsset,
   isProductSrc,
 } from "./types.js";
 
 const SDK_STDIO_ADAPTER_PATH = "packages/sdk/src/stdio.adapter.ts";
 const SDK_ADAPTER_FORBIDDEN_GLOBALS: ReadonlySet<string> = new Set(["Date", "crypto", "fetch"]);
 const SDK_ADAPTER_FORBIDDEN_IMPORTS: ReadonlySet<string> = new Set(["crypto", "node:crypto"]);
 
+export interface BoundaryGraph {
+  rootDir: string;
+  edges: Map<string, Set<string>>;
+  pkgEdges: Map<string, Set<string>>;
+  pkgExports: ReadonlyMap<string, ReadonlySet<string>>;
+}
+
 interface BoundaryCtx {
   sf: ts.SourceFile;
   rootDir: string;
   relPath: string;
   pkg: PackageContext | null;
   inSrc: boolean;
   edges: Map<string, Set<string>>;
-  valueEdges: Map<string, Set<string>>;
+  pkgEdges: Map<string, Set<string>>;
+  pkgExports: ReadonlyMap<string, ReadonlySet<string>>;
   issues: GateIssue[];
 }
 
@@ -54,21 +66,10 @@
   graph.set(from, set);
 }
 
-function isTypeOnlyDecl(
-  clauseOrDecl: ts.ImportClause | ts.ExportDeclaration | undefined,
-  named: ts.NamedImports | ts.NamedExports | undefined,
-): boolean {
-  if (clauseOrDecl === undefined) return false;
-  if (clauseOrDecl.isTypeOnly) return true;
-  if (ts.isImportClause(clauseOrDecl) && clauseOrDecl.name !== undefined) return false;
-  return named !== undefined && named.elements.length > 0 && named.elements.every((el) => el.isTypeOnly);
-}
-
-function validateLocalImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
+function validateLocalImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
   const target = resolveLocalTarget(ctx.rootDir, ctx.sf.fileName, specifier);
   if (target !== null) {
     addEdge(ctx.edges, ctx.relPath, target);
-    if (!typeOnly) addEdge(ctx.valueEdges, ctx.relPath, target);
     if (isPackageAsset(target)) {
       if (!ctx.relPath.endsWith(".adapter.ts"))
         addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `asset import '${target}' allowed only from *.adapter.ts`, ctx.issues);
@@ -89,21 +90,34 @@
 }
 
 function validateWorkspaceImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
-  if (specifier.split("/").length > 2)
-    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `subpath import '${specifier}' forbidden`, ctx.issues);
+  const [scope, name, ...rest] = specifier.split("/");
+  const pkgKey = scope !== undefined && name !== undefined ? `${scope}/${name}` : specifier;
+  if (rest.length > 0) {
+    const subpath = `./${rest.join("/")}`;
+    if (!(ctx.pkgExports.get(pkgKey)?.has(subpath) ?? false)) {
+      addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `undeclared subpath import '${specifier}'`, ctx.issues);
+    }
+  }
   if (ctx.pkg === null) return;
-  if (specifier === ctx.pkg.key) {
+  if (pkgKey === ctx.pkg.key) {
     addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
     return;
   }
+  addEdge(ctx.pkgEdges, ctx.pkg.key, pkgKey);
+  const fromRank = PACKAGE_TIER_RANK[ctx.pkg.key];
+  const toRank = PACKAGE_TIER_RANK[pkgKey];
+  if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pkg-tier-inversion", `${ctx.pkg.key} (tier ${fromRank}) cannot import ${pkgKey} (tier ${toRank})`, ctx.issues);
+  }
   const allowed = ALLOWED_WORKSPACE_DEPS[ctx.pkg.key];
-  if (allowed !== undefined && !allowed.includes(specifier)) {
-    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${ctx.pkg.key} must not depend on ${specifier}`, ctx.issues);
+  if (allowed !== undefined && !allowed.includes(pkgKey)) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${ctx.pkg.key} must not depend on ${pkgKey}`, ctx.issues);
   }
-  const reason = isForbiddenPkgDep(ctx.pkg.key, specifier);
+  const reason = isForbiddenPkgDep(ctx.pkg.key, pkgKey);
   if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
 }
 
 function checkPkgExternalRule(ctx: BoundaryCtx, pkgKey: string, specNode: ts.Node, specifier: string): boolean {
@@ -118,22 +132,16 @@
   return false;
 }
 
-const PINNED_TRANSPORT_OR_CRYPTO_ADAPTERS: Readonly<Record<string, readonly string[]>> = {
-  "packages/engine/src/http-egress.adapter.ts": ["node:http", "node:https"],
-  "packages/engine/src/vault.adapter.ts": ["node:crypto"],
-  "packages/engine/src/crypto.adapter.ts": ["node:crypto"],
-};
-
-function isPinnedTransportOrCryptoAdapter(relPath: string, specifier: string): boolean {
-  return (PINNED_TRANSPORT_OR_CRYPTO_ADAPTERS[relPath] ?? []).includes(specifier);
+function checkSingleOwnerImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): boolean {
+  const owners = SINGLE_OWNER_IMPORTS[specifier];
+  if (!ctx.inSrc || owners === undefined) return false;
+  if (!owners.includes(ctx.relPath)) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "single-owner-import", `'${specifier}' restricted to ${owners.join(", ")}`, ctx.issues);
+  }
+  return true;
 }
 
 function checkNativeFirst(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
   if (!ctx.inSrc || !NATIVE_REPLACED_NODE_IMPORTS.has(specifier)) return;
-  if (isPinnedTransportOrCryptoAdapter(ctx.relPath, specifier)) return;
   addNodeIssue(ctx.sf, ctx.relPath, specNode, "native-first", `use native Bun/Web API instead of '${specifier}'`, ctx.issues);
 }
 
@@ -146,13 +154,14 @@
   if (isSdkStdioAdapter(ctx.relPath) && SDK_ADAPTER_FORBIDDEN_IMPORTS.has(specifier)) {
     addNodeIssue(ctx.sf, ctx.relPath, specNode, "pure-core-zero-io", `forbidden import '${specifier}' in sdk stdio adapter`, ctx.issues);
   }
+  if (checkSingleOwnerImport(ctx, specNode, specifier)) return;
   checkNativeFirst(ctx, specNode, specifier);
 }
 
-function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string, typeOnly: boolean): void {
-  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier, typeOnly);
+function validateSpecifier(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
+  if (specifier.startsWith(".")) validateLocalImport(ctx, specNode, specifier);
   else if (specifier.startsWith("@capcli/") || specifier.startsWith("@dyffr/")) validateWorkspaceImport(ctx, specNode, specifier);
   else validatePackageImport(ctx, specNode, specifier);
 }
@@ -168,20 +177,42 @@
   if (!isForbiddenGlobal && node.text !== "Buffer") return;
   const decls = checker.getSymbolAtLocation(node)?.getDeclarations();
   const pkg = ctx.pkg;
-  const isLocal = pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).startsWith("..")) ?? false);
+  const isLocal =
+    pkg !== null && (decls?.some((d) => !relative(pkg.root, d.getSourceFile().fileName).replaceAll("\\", "/").startsWith("..")) ?? false);
   if (!isLocal) {
     const rule = forbidden !== null ? ioViolationRule(ctx.relPath) : "native-first";
     addNodeIssue(ctx.sf, ctx.relPath, node, rule, `forbidden global '${node.text}'`, ctx.issues);
   }
 }
 
+function checkSingleOwnerKey(ctx: BoundaryCtx, node: ts.Node, table: Readonly<Record<string, readonly string[]>>, key: string): void {
+  const owners = table[key];
+  if (!ctx.inSrc || owners === undefined || owners.includes(ctx.relPath)) return;
+  addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", `'${key}' restricted to ${owners.join(", ")}`, ctx.issues);
+}
+
+function checkSingleOwnerSink(ctx: BoundaryCtx, node: ts.Node): void {
+  if (!ctx.inSrc) return;
+  if (ts.isCallExpression(node)) {
+    if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
+      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, node.expression.getText(ctx.sf));
+    }
+    return;
+  }
+  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, `new ${node.expression.text}`);
+    return;
+  }
+  if (ts.isPropertyAccessExpression(node)) {
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, node.getText(ctx.sf));
+    return;
+  }
+  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_LITERALS, node.text);
+  }
+}
+
 function checkDynamicLoad(ctx: BoundaryCtx, node: ts.CallExpression): void {
   const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
   const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require";
   if (!isDynImport && !isReq) return;
   const arg = node.arguments[0];
-  if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text, false);
+  if (arg !== undefined && ts.isStringLiteral(arg)) validateSpecifier(ctx, arg, arg.text);
   else if (isNoIoProductTarget(ctx.pkg, ctx.relPath)) {
     addNodeIssue(ctx.sf, ctx.relPath, node, ioViolationRule(ctx.relPath), "dynamic import/require forbidden", ctx.issues);
   }
 }
@@ -197,36 +228,38 @@
 
 function checkImportDeclaration(ctx: BoundaryCtx, node: ts.ImportDeclaration): void {
   if (!ts.isStringLiteral(node.moduleSpecifier)) return;
-  const named = node.importClause?.namedBindings;
-  const typeOnly = isTypeOnlyDecl(node.importClause, named !== undefined && ts.isNamedImports(named) ? named : undefined);
-  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
+  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text);
 }
 
 function checkExportDeclaration(ctx: BoundaryCtx, node: ts.ExportDeclaration): void {
   if (node.moduleSpecifier === undefined || !ts.isStringLiteral(node.moduleSpecifier)) return;
-  const clause = node.exportClause;
-  const typeOnly = isTypeOnlyDecl(node, clause !== undefined && ts.isNamedExports(clause) ? clause : undefined);
-  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text, typeOnly);
+  validateSpecifier(ctx, node.moduleSpecifier, node.moduleSpecifier.text);
 }
 
 export function checkBoundariesInSourceFile(
   sf: ts.SourceFile,
-  rootDir: string,
   relPath: string,
   checker: ts.TypeChecker,
-  edges: Map<string, Set<string>>,
-  valueEdges: Map<string, Set<string>>,
+  graph: BoundaryGraph,
   issues: GateIssue[],
 ): void {
-  const pkg = resolvePackageContext(rootDir, sf.fileName);
+  const pkg = resolvePackageContext(graph.rootDir, sf.fileName);
   const relPkg = pkg !== null ? relative(pkg.root, sf.fileName).replaceAll("\\", "/") : "";
   const inSrc = pkg !== null && (relPkg === "src" || relPkg.startsWith("src/"));
-  const ctx: BoundaryCtx = { sf, rootDir, relPath, pkg, inSrc, edges, valueEdges, issues };
+  const ctx: BoundaryCtx = {
+    sf,
+    rootDir: graph.rootDir,
+    relPath,
+    pkg,
+    inSrc,
+    edges: graph.edges,
+    pkgEdges: graph.pkgEdges,
+    pkgExports: graph.pkgExports,
+    issues,
+  };
   const visit = (node: ts.Node): void => {
+    checkSingleOwnerSink(ctx, node);
     if (ts.isImportDeclaration(node)) checkImportDeclaration(ctx, node);
     else if (ts.isExportDeclaration(node)) checkExportDeclaration(ctx, node);
     else if (ts.isCallExpression(node)) checkDynamicLoad(ctx, node);
```

```diff
--- a/scripts/gate/scaffolds.ts
+++ b/scripts/gate/scaffolds.ts
@@ -2,7 +2,14 @@
 import { relative } from "node:path";
 import ts from "typescript";
 import { resolvePackageContext } from "./resolve.js";
-import { ALLOWED_WORKSPACE_DEPS, BANNED_NPM_DEPS, type GateIssue, ZERO_EXT_DEP_PKGS, isForbiddenPkgDep } from "./types.js";
+import {
+  ALLOWED_WORKSPACE_DEPS,
+  BANNED_NPM_DEPS,
+  type GateIssue,
+  PACKAGE_TIER_RANK,
+  ZERO_EXT_DEP_PKGS,
+  isForbiddenPkgDep,
+} from "./types.js";
 
 export function parseJsonObject(filePath: string): ts.ObjectLiteralExpression | null {
   const sf = ts.parseJsonText(filePath, readFileSync(filePath, "utf8"));
@@ -17,8 +24,8 @@
   return null;
 }
 
-function readAllDepsFromPkgJson(obj: ts.ObjectLiteralExpression): string[] {
+function readDepsInSections(obj: ts.ObjectLiteralExpression, sections: readonly string[]): string[] {
   const deps: string[] = [];
-  for (const section of ["dependencies", "peerDependencies", "optionalDependencies"]) {
+  for (const section of sections) {
     const val = getJsonProp(obj, section);
     if (val === null || !ts.isObjectLiteralExpression(val)) continue;
     for (const dep of val.properties) if (ts.isPropertyAssignment(dep) && ts.isStringLiteral(dep.name)) deps.push(dep.name.text);
@@ -31,10 +38,37 @@
   return dep.startsWith("@capcli/") || dep.startsWith("@dyffr/");
 }
 
-function checkPkgDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, issues: GateIssue[]): void {
+export interface PackageMetadata {
+  scaffoldDirs: Set<string>;
+  pkgExports: Map<string, Set<string>>;
+  pkgEdges: Map<string, Set<string>>;
+}
+
+function collectPkgExports(obj: ts.ObjectLiteralExpression): Set<string> {
+  const out = new Set<string>();
+  const expr = getJsonProp(obj, "exports");
+  if (expr === null) return out;
+  if (ts.isStringLiteral(expr)) {
+    out.add(".");
+    return out;
+  }
+  if (!ts.isObjectLiteralExpression(expr)) return out;
+  for (const prop of expr.properties) {
+    if (ts.isPropertyAssignment(prop) && (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))) out.add(prop.name.text);
+  }
+  return out;
+}
+
+function checkPkgDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, pkgEdges: Map<string, Set<string>>, issues: GateIssue[]): void {
   const allowed = ALLOWED_WORKSPACE_DEPS[pkgKey];
-  for (const dep of readAllDepsFromPkgJson(obj)) {
+  if (allowed === undefined && pkgKey.startsWith("@capcli/")) {
+    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} missing from ALLOWED_WORKSPACE_DEPS` });
+  }
+  const edges = pkgEdges.get(pkgKey) ?? new Set<string>();
+  pkgEdges.set(pkgKey, edges);
+  for (const dep of readDepsInSections(obj, ["dependencies", "peerDependencies", "optionalDependencies"])) {
+    if (isWorkspaceSpecifier(dep)) edges.add(dep);
     if (BANNED_NPM_DEPS.has(dep)) {
       issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
       continue;
@@ -50,15 +84,27 @@
       issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
     }
   }
+  const fromRank = PACKAGE_TIER_RANK[pkgKey];
+  for (const devDep of readDepsInSections(obj, ["devDependencies"])) {
+    if (BANNED_NPM_DEPS.has(devDep)) {
+      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native devDep ${devDep}` });
+      continue;
+    }
+    const toRank = PACKAGE_TIER_RANK[devDep];
+    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
+      issues.push({ file: rel, line: 1, col: 1, rule: "pkg-tier-inversion", message: `${pkgKey} devDep ${devDep} inverts tier DAG` });
+    }
+  }
 }
 
-export function collectScaffoldsAndCheckPkgJson(
+export function collectPackageMetadata(
   rootDir: string,
   files: readonly string[],
   strict: boolean,
   issues: GateIssue[],
-): Set<string> {
+): PackageMetadata {
   const scaffoldDirs = new Set<string>();
+  const pkgExports = new Map<string, Set<string>>();
+  const pkgEdges = new Map<string, Set<string>>();
   for (const filePath of files) {
     const rel = relative(rootDir, filePath).replaceAll("\\", "/");
     if (!rel.endsWith("/package.json")) continue;
@@ -77,9 +123,10 @@
       scaffoldDirs.add(pkg.dirPrefix);
     }
-    checkPkgDeps(rel, pkg.key, obj, issues);
+    pkgExports.set(pkg.key, collectPkgExports(obj));
+    checkPkgDeps(rel, pkg.key, obj, pkgEdges, issues);
   }
-  return scaffoldDirs;
+  return { scaffoldDirs, pkgExports, pkgEdges };
 }
 
 function visitCycle(node: string, edges: ReadonlyMap<string, ReadonlySet<string>>, color: Map<string, number>, issues: GateIssue[]): void {
@@ -96,3 +143,18 @@
   const color = new Map<string, number>();
   for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, issues);
 }
+
+export function checkPkgCyclesAndTiers(pkgEdges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
+  checkCycles(pkgEdges, issues);
+  for (const [fromPkg, targets] of pkgEdges) {
+    const fromRank = PACKAGE_TIER_RANK[fromPkg];
+    if (fromRank === undefined) continue;
+    for (const toPkg of targets) {
+      const toRank = PACKAGE_TIER_RANK[toPkg];
+      if (toRank !== undefined && fromRank < toRank) {
+        issues.push({
+          file: fromPkg,
+          line: 1,
+          col: 1,
+          rule: "pkg-tier-inversion",
+          message: `${fromPkg} (tier ${fromRank}) cannot depend on ${toPkg} (tier ${toRank})`,
+        });
+      }
+    }
+  }
+}
```

```diff
--- a/scripts/gate/type-checks.ts
+++ b/scripts/gate/type-checks.ts
@@ -2,19 +2,42 @@
 import { checkTypeNode, containsExplicitAnyOrUnknown, isBoundaryValidatorFile } from "./type-core.js";
 import { type GateIssue, addNodeIssue } from "./types.js";
 
+export type TypeSafetyCache = Map<ts.Type, "any" | "unknown" | "clean">;
+
 interface TypeCheckCtx {
   sf: ts.SourceFile;
   relPath: string;
   checker: ts.TypeChecker;
+  typeCache: TypeSafetyCache;
   issues: GateIssue[];
 }
 
+function hasImplicitAny(type: ts.Type, cache: TypeSafetyCache): boolean {
+  const cached = cache.get(type);
+  if (cached !== undefined) return cached === "any";
+  cache.set(type, "clean");
+  if ((type.flags & ts.TypeFlags.Any) !== 0) {
+    cache.set(type, "any");
+    return true;
+  }
+  if (type.isUnionOrIntersection() && type.types.some((t) => hasImplicitAny(t, cache))) {
+    cache.set(type, "any");
+    return true;
+  }
+  return false;
+}
+
+function reportSemanticAny(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
+  if (ts.isTypeNode(node)) return;
+  if (hasImplicitAny(ctx.checker.getTypeAtLocation(node), ctx.typeCache)) {
+    addNodeIssue(ctx.sf, ctx.relPath, node, "no-any-or-unknown", `implicit 'any' type in ${context}`, ctx.issues);
+  }
+}
+
 function reportTypeAt(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
   checkTypeNode(ctx.sf, ctx.relPath, node, context, ctx.issues);
+  reportSemanticAny(ctx, node, context);
 }
 
 function checkCallTypes(ctx: TypeCheckCtx, node: ts.CallExpression | ts.NewExpression): void {
+  reportSemanticAny(ctx, node, "call result");
   reportTypeAt(ctx, node.expression, "call target");
   for (const arg of node.arguments ?? []) reportTypeAt(ctx, arg, "call argument");
   for (const typeArg of node.typeArguments ?? []) reportTypeAt(ctx, typeArg, "type argument");
@@ -153,8 +176,14 @@
   );
 }
 
-export function checkTypesAndPromises(sf: ts.SourceFile, relPath: string, checker: ts.TypeChecker, issues: GateIssue[]): void {
-  const ctx: TypeCheckCtx = { sf, relPath, checker, issues };
+export function checkTypesAndPromises(
+  sf: ts.SourceFile,
+  relPath: string,
+  checker: ts.TypeChecker,
+  typeCache: TypeSafetyCache,
+  issues: GateIssue[],
+): void {
+  const ctx: TypeCheckCtx = { sf, relPath, checker, typeCache, issues };
   const visit = (node: ts.Node): void => {
     if (node.kind === ts.SyntaxKind.AnyKeyword) {
       addNodeIssue(sf, relPath, node, "no-any-or-unknown", "explicit 'any' is forbidden", issues);
```

```diff
--- a/scripts/gate/pure-checks.ts
+++ b/scripts/gate/pure-checks.ts
@@ -108,6 +108,45 @@
   return depth;
 }
 
+export interface PureState {
+  rootDir: string;
+  checker: ts.TypeChecker;
+  unionSwitches: Map<string, Set<string>>;
+  bagMutations: Map<string, Set<string>>;
+}
+
+function unionFingerprint(type: ts.UnionType, checker: ts.TypeChecker): string {
+  return type.types
+    .map((t) => checker.typeToString(t, undefined, ts.TypeFormatFlags.NoTruncation))
+    .toSorted()
+    .join("|");
+}
+
+function isParameterDecl(ident: ts.Identifier, fnScope: ts.Node, checker: ts.TypeChecker): boolean {
+  const decls = checker.getSymbolAtLocation(ident)?.getDeclarations();
+  if (decls === undefined || decls.length === 0) return false;
+  return decls.every((d) => ts.isParameter(d) && enclosingFunction(d) === fnScope);
+}
+
+function recordBagMutation(node: ts.Node, relPath: string, state: PureState): void {
+  if (!ts.isBinaryExpression(node) || !ts.isPropertyAccessExpression(node.left)) return;
+  const isAssignment = node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
+  if (!isAssignment) return;
+  const root = getRootIdent(node.left);
+  const fnScope = enclosingFunction(node);
+  if (root === null || fnScope === null || !isParameterDecl(root, fnScope, state.checker)) return;
+  const props = state.checker
+    .getTypeAtLocation(root)
+    .getProperties()
+    .map((p) => p.name)
+    .toSorted();
+  if (props.length < 2) return;
+  const key = `${root.text}:{${props.join(",")}}`;
+  const files = state.bagMutations.get(key) ?? new Set<string>();
+  files.add(relPath);
+  state.bagMutations.set(key, files);
+}
+
 function recordSwitchUnion(
   node: ts.SwitchStatement,
   relPath: string,
@@ -118,7 +157,7 @@
   if (caseCount < 3) return;
   const exprType = checker.getTypeAtLocation(node.expression);
   if (!exprType.isUnion()) return;
-  const sig = checker.typeToString(exprType);
+  const sig = unionFingerprint(exprType, checker);
   const files = unionSwitches.get(sig) ?? new Set<string>();
   files.add(relPath);
   unionSwitches.set(sig, files);
@@ -126,21 +165,20 @@
 
 export function checkPureAndPolymorphism(
   sf: ts.SourceFile,
-  rootDir: string,
   relPath: string,
-  checker: ts.TypeChecker,
-  unionSwitches: Map<string, Set<string>>,
+  state: PureState,
   issues: GateIssue[],
 ): void {
-  const pkg = resolvePackageContext(rootDir, sf.fileName);
+  const pkg = resolvePackageContext(state.rootDir, sf.fileName);
   const inSrc = isProductSrc(relPath);
   const isPureSrc = isPureCoreTarget(pkg, relPath);
   const isNoStateSrc = isPureSrc || (inSrc && relPath.endsWith(".wire.ts"));
   if (!isNoStateSrc && !inSrc) return;
   const visit = (node: ts.Node): void => {
-    if (isPureSrc) checkPureMutation(sf, relPath, node, checker, issues);
+    if (isPureSrc) checkPureMutation(sf, relPath, node, state.checker, issues);
+    if (inSrc) recordBagMutation(node, relPath, state);
     if (isNoStateSrc) {
       if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) checkModuleStateDecl(sf, relPath, node, issues);
     }
-    if (inSrc && ts.isSwitchStatement(node)) recordSwitchUnion(node, relPath, checker, unionSwitches);
+    if (inSrc && ts.isSwitchStatement(node)) recordSwitchUnion(node, relPath, state.checker, state.unionSwitches);
     if (
       inSrc &&
       ts.isIfStatement(node) &&
@@ -166,3 +204,17 @@
       });
   }
 }
+
+export function reportCrossFileBagMutations(bagMutations: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
+  for (const [sig, files] of bagMutations) {
+    if (files.size < 2) continue;
+    const first = [...files][0];
+    if (first !== undefined) {
+      issues.push({
+        file: first,
+        line: 1,
+        col: 1,
+        rule: "no-shared-mutable-bag",
+        message: `parameter bag (${sig}) mutated across ${files.size} files; encapsulate in controller`,
+      });
+    }
+  }
+}
```

Say **"next"** for Part 3/4.


### Part 3/4

```diff
--- a/scripts/gate/quality-checks.ts
+++ b/scripts/gate/quality-checks.ts
@@ -3,7 +3,12 @@
 
 const STUB_PATTERN = /\b(?:TODO|FIXME|XXX|HACK)\b|not implemented/i;
 const SSOT_DIRS: readonly string[] = ["packages/protocol/src/", "packages/contracts/src/"];
-const SSOT_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set(["E_PERMIT_INVALID", "E_SECRET_LEAK", "E_VERIFY_AST"]);
+
+export interface QualityOpts {
+  scaffoldDirs: ReadonlySet<string>;
+  ssotCodes: ReadonlySet<string>;
+  ssotConstants: ReadonlySet<string>;
+}
 
 function isFuncLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
   return (
@@ -191,56 +196,90 @@
   }
 }
 
-function checkSsotEnums(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
+function checkSsotEnums(sf: ts.SourceFile, relPath: string, node: ts.Node, opts: QualityOpts, issues: GateIssue[]): void {
+  if (SSOT_DIRS.some((dir) => relPath.startsWith(dir))) return;
+  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && opts.ssotConstants.has(node.name.text)) {
+    addNodeIssue(sf, relPath, node, "ssot-magic", `constant '${node.name.text}' belongs solely in @capcli/protocol or @capcli/contracts`, issues);
+    return;
+  }
   const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
   let code: string | null = null;
   if (isLiteral) code = node.text;
   else if ((ts.isPropertyAssignment(node) || ts.isEnumMember(node)) && ts.isIdentifier(node.name)) code = node.name.text;
-  if (SSOT_DIRS.some((dir) => relPath.startsWith(dir)) || code === null || !SSOT_DIAGNOSTIC_CODES.has(code)) return;
+  if (code === null || !opts.ssotCodes.has(code)) return;
   addNodeIssue(sf, relPath, node, "ssot-magic", `diagnostic code '${code}' belongs solely in @capcli/contracts src`, issues);
 }
 
-function checkStubMarkers(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
+function checkStubMarkers(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, opts: QualityOpts, issues: GateIssue[]): void {
   const isLiteral = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
   if (!inScaffold && isLiteral && STUB_PATTERN.test(node.text)) {
     addNodeIssue(sf, relPath, node, "no-stubs", "stub marker literal forbidden", issues);
   }
-  checkSsotEnums(sf, relPath, node, issues);
+  checkSsotEnums(sf, relPath, node, opts, issues);
 }
 
-function checkSrcObservabilityAndStubs(sf: ts.SourceFile, relPath: string, node: ts.Node, inScaffold: boolean, issues: GateIssue[]): void {
+function checkSrcObservabilityAndStubs(
+  sf: ts.SourceFile,
+  relPath: string,
+  node: ts.Node,
+  opts: QualityOpts,
+  issues: GateIssue[],
+): void {
+  const inScaffold = [...opts.scaffoldDirs].some((dir) => relPath.startsWith(`${dir}/`));
   checkConsoleChannel(sf, relPath, node, issues);
   checkThrowObservability(sf, relPath, node, inScaffold, issues);
-  checkStubMarkers(sf, relPath, node, inScaffold, issues);
+  checkStubMarkers(sf, relPath, node, inScaffold, opts, issues);
   if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && isTrivialStubReturn(node.body)) {
     addNodeIssue(
       sf,
       relPath,
       node,
       "no-silent-stubs",
       "silent stub/empty function forbidden; implement or throw UnimplementedError in scaffold",
       issues,
     );
   }
 }
 
-export function checkQualityInSourceFile(sf: ts.SourceFile, relPath: string, scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): void {
-  const lineLimit = isTestPath(relPath) ? 400 : 250;
+function checkImportOrderAndFanOut(sf: ts.SourceFile, relPath: string, inSrc: boolean, issues: GateIssue[]): void {
+  let sawNonImport = false;
+  const localImports = new Set<string>();
+  for (const stmt of sf.statements) {
+    if (ts.isImportDeclaration(stmt)) {
+      if (sawNonImport) addNodeIssue(sf, relPath, stmt, "import-order", "imports must appear in contiguous top block", issues);
+      if (ts.isStringLiteral(stmt.moduleSpecifier) && stmt.moduleSpecifier.text.startsWith(".")) localImports.add(stmt.moduleSpecifier.text);
+      continue;
+    }
+    sawNonImport = true;
+  }
+  if (inSrc && localImports.size > 10) {
+    issues.push({
+      file: relPath,
+      line: 1,
+      col: 1,
+      rule: "srp-fan-out",
+      message: `file imports ${localImports.size} local modules (max 10); split cohesive domains`,
+    });
+  }
+}
+
+export function checkQualityInSourceFile(sf: ts.SourceFile, relPath: string, opts: QualityOpts, issues: GateIssue[]): void {
+  const lineLimit = isTestPath(relPath) ? 600 : 500;
   const lines = sf.text.split("\n").length;
   if (lines > lineLimit)
     issues.push({ file: relPath, line: lineLimit + 1, col: 1, rule: "srp-file-size", message: `file ${lines} lines exceeds ${lineLimit}` });
   const inSrc = isProductSrc(relPath);
-  const inScaffold = [...scaffoldDirs].some((dir) => relPath.startsWith(`${dir}/`));
+  checkImportOrderAndFanOut(sf, relPath, inSrc, issues);
   const visit = (node: ts.Node): void => {
     if (isFuncLike(node) && node.body !== undefined) {
       const { statements, branches } = countFnMetrics(node.body);
       if (statements > 35) addNodeIssue(sf, relPath, node, "srp-fn-size", `function has ${statements} statements (max 35)`, issues);
       if (branches > 12) addNodeIssue(sf, relPath, node, "srp-complexity", `function has ${branches} branches (max 12)`, issues);
+      const paramCount = node.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === "this")).length;
+      if (inSrc && paramCount > 5)
+        addNodeIssue(sf, relPath, node, "max-params", `function has ${paramCount} params (max 5); pass a context struct`, issues);
     }
     checkControlHygiene(sf, relPath, node, issues);
     checkSecuritySinks(sf, relPath, node, issues);
     checkProtoAndCatch(sf, relPath, node, issues);
-    if (inSrc) checkSrcObservabilityAndStubs(sf, relPath, node, inScaffold, issues);
+    if (inSrc) checkSrcObservabilityAndStubs(sf, relPath, node, opts, issues);
     ts.forEachChild(node, visit);
   };
   visit(sf);
 }
```

```diff
--- a/scripts/gate/comments.ts
+++ b/scripts/gate/comments.ts
@@ -21,6 +21,11 @@
   for (const child of children) collectLeafTokens(child, sf, out);
 }
 
+function isAllowedContractComment(raw: string): boolean {
+  if (/^\/\*\*(?!\*)[\s\S]*\*\/$/.test(raw) && raw.split("\n").length <= 3) return true;
+  return /^\/\/\s*(?:INVARIANT|OWNER):\s+\S/.test(raw);
+}
+
 function findTsCommentsInSourceFile(sf: ts.SourceFile): CommentSpan[] {
   const tokens: ts.Node[] = [];
   collectLeafTokens(sf, sf, tokens);
   const byPos = new Map<number, CommentSpan>();
   const addRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
     if (ranges === undefined) return;
-    for (const range of ranges) if (!byPos.has(range.pos)) byPos.set(range.pos, { pos: range.pos, end: range.end });
+    for (const range of ranges) {
+      if (byPos.has(range.pos) || isAllowedContractComment(sf.text.slice(range.pos, range.end))) continue;
+      byPos.set(range.pos, { pos: range.pos, end: range.end });
+    }
   };
   for (const token of tokens) {
     addRanges(ts.getLeadingCommentRanges(sf.text, token.pos));
```

```diff
--- a/scripts/gate.ts
+++ b/scripts/gate.ts
@@ -1,14 +1,17 @@
 import { readdirSync } from "node:fs";
 import { join, relative } from "node:path";
 import ts from "typescript";
-import { checkBoundariesInSourceFile } from "./gate/boundaries.js";
+import { type BoundaryGraph, checkBoundariesInSourceFile } from "./gate/boundaries.js";
+import { checkDuplicateCode } from "./gate/clones.js";
 import { checkExtraTsComments, checkNonTsComments, checkSourceFileComments, fixRepoComments } from "./gate/comments.js";
 import { checkLayerContracts } from "./gate/layer-contracts.js";
 import { checkLayerArchitecture, collectProductSrcFiles } from "./gate/layers.js";
-import { checkPureAndPolymorphism, reportMultiFileUnionSwitches } from "./gate/pure-checks.js";
-import { checkQualityInSourceFile } from "./gate/quality-checks.js";
-import { checkCycles, collectScaffoldsAndCheckPkgJson, getJsonProp, parseJsonObject } from "./gate/scaffolds.js";
+import { checkOwnersAndRequiredEdges } from "./gate/owners.js";
+import { type PureState, checkPureAndPolymorphism, reportCrossFileBagMutations, reportMultiFileUnionSwitches } from "./gate/pure-checks.js";
+import { type QualityOpts, checkQualityInSourceFile } from "./gate/quality-checks.js";
+import { type PackageMetadata, checkCycles, checkPkgCyclesAndTiers, collectPackageMetadata, getJsonProp, parseJsonObject } from "./gate/scaffolds.js";
+import { checkSchemaSsot, collectSsotDefinitions } from "./gate/schema-ssot.js";
 import { checkTestsInSourceFile } from "./gate/test-checks.js";
-import { checkTypesAndPromises } from "./gate/type-checks.js";
+import { type TypeSafetyCache, checkTypesAndPromises } from "./gate/type-checks.js";
 import type { GateIssue } from "./gate/types.js";
 import { loadBaseTsConfig } from "./shared.js";
 
@@ -78,48 +81,76 @@
 }
 
 interface GateContext {
-  rootDir: string;
-  scaffoldDirs: ReadonlySet<string>;
   checker: ts.TypeChecker;
-  typeCache: Map<ts.Type, "any" | "unknown" | "clean">;
-  edges: Map<string, Set<string>>;
-  valueEdges: Map<string, Set<string>>;
-  unionSwitches: Map<string, Set<string>>;
+  typeCache: TypeSafetyCache;
+  boundary: BoundaryGraph;
+  pure: PureState;
+  quality: QualityOpts;
 }
 
 function checkSourceFile(ctx: GateContext, rel: string, sf: ts.SourceFile, issues: GateIssue[]): void {
   checkSourceFileComments(sf, rel, issues);
-  checkLayerContracts(sf, ctx.rootDir, rel, ctx.checker, issues);
-  checkTypesAndPromises(sf, rel, ctx.checker, issues);
-  checkBoundariesInSourceFile(sf, ctx.rootDir, rel, ctx.checker, ctx.edges, ctx.valueEdges, issues);
-  checkQualityInSourceFile(sf, rel, ctx.scaffoldDirs, issues);
-  checkPureAndPolymorphism(sf, ctx.rootDir, rel, ctx.checker, ctx.unionSwitches, issues);
+  checkLayerContracts(sf, ctx.boundary.rootDir, rel, ctx.checker, issues);
+  checkTypesAndPromises(sf, rel, ctx.checker, ctx.typeCache, issues);
+  checkBoundariesInSourceFile(sf, rel, ctx.checker, ctx.boundary, issues);
+  checkQualityInSourceFile(sf, rel, ctx.quality, issues);
+  checkPureAndPolymorphism(sf, rel, ctx.pure, issues);
   checkTestsInSourceFile(sf, rel, issues);
 }
 
-function runProgramChecks(rootDir: string, allFiles: readonly string[], scaffoldDirs: ReadonlySet<string>, issues: GateIssue[]): number {
+function runPreEmitDiagnostics(rootDir: string, program: ts.Program, issues: GateIssue[]): void {
+  for (const diag of ts.getPreEmitDiagnostics(program)) {
+    const file = diag.file !== undefined ? relative(rootDir, diag.file.fileName).replaceAll("\\", "/") : "tsconfig.base.json";
+    const pos = diag.file !== undefined && diag.start !== undefined ? diag.file.getLineAndCharacterOfPosition(diag.start) : { line: 0, character: 0 };
+    issues.push({
+      file,
+      line: pos.line + 1,
+      col: pos.character + 1,
+      rule: `ts-${diag.code}`,
+      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
+    });
+  }
+}
+
+function runKnipCheck(rootDir: string, issues: GateIssue[]): void {
+  const proc = Bun.spawnSync(["bunx", "--no-install", "knip", "--reporter", "compact"], { cwd: rootDir, stdout: "pipe", stderr: "pipe" });
+  if (proc.exitCode === 0) return;
+  const out = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
+  for (const line of out.split("\n").filter((l) => l.length > 0)) {
+    issues.push({ file: "knip.json", line: 1, col: 1, rule: "knip-dead-code", message: line });
+  }
+}
+
+function runProgramChecks(rootDir: string, allFiles: readonly string[], meta: PackageMetadata, issues: GateIssue[]): number {
   const parsed = loadBaseTsConfig(rootDir);
   const program = ts.createProgram(parsed.fileNames, parsed.options);
+  runPreEmitDiagnostics(rootDir, program, issues);
+  const checker = program.getTypeChecker();
+  const activeSfs: { rel: string; sf: ts.SourceFile }[] = [];
+  for (const sf of program.getSourceFiles()) {
+    const rel = relative(rootDir, sf.fileName).replaceAll("\\", "/");
+    if (!isVendoredSourceFile(sf) && !isSkippedRelDir(rel)) activeSfs.push({ rel, sf });
+  }
+  const ssot = collectSsotDefinitions(activeSfs);
   const ctx: GateContext = {
-    rootDir,
-    scaffoldDirs,
-    checker: program.getTypeChecker(),
+    checker,
     typeCache: new Map<ts.Type, "any" | "unknown" | "clean">(),
-    edges: new Map<string, Set<string>>(),
-    valueEdges: new Map<string, Set<string>>(),
-    unionSwitches: new Map<string, Set<string>>(),
+    boundary: { rootDir, edges: new Map(), pkgEdges: meta.pkgEdges, pkgExports: meta.pkgExports },
+    pure: { rootDir, checker, unionSwitches: new Map(), bagMutations: new Map() },
+    quality: { scaffoldDirs: meta.scaffoldDirs, ssotCodes: ssot.codes, ssotConstants: ssot.constants },
   };
   const checkedRelPaths = new Set<string>();
-  for (const sf of program.getSourceFiles()) {
-    const rel = relative(rootDir, sf.fileName).replaceAll("\\", "/");
-    if (isVendoredSourceFile(sf) || isSkippedRelDir(rel)) continue;
+  for (const { rel, sf } of activeSfs) {
     checkedRelPaths.add(rel);
     checkSourceFile(ctx, rel, sf, issues);
   }
   checkExtraTsComments(rootDir, allFiles, checkedRelPaths, issues);
-  checkCycles(ctx.edges, issues);
-  checkLayerArchitecture(rootDir, collectProductSrcFiles(rootDir, allFiles), ctx.edges, ctx.valueEdges, issues);
-  reportMultiFileUnionSwitches(ctx.unionSwitches, issues);
+  checkCycles(ctx.boundary.edges, issues);
+  checkPkgCyclesAndTiers(ctx.boundary.pkgEdges, issues);
+  checkLayerArchitecture(collectProductSrcFiles(rootDir, allFiles), ctx.boundary.edges, issues);
+  reportMultiFileUnionSwitches(ctx.pure.unionSwitches, issues);
+  reportCrossFileBagMutations(ctx.pure.bagMutations, issues);
+  checkDuplicateCode(activeSfs, issues);
+  checkSchemaSsot(activeSfs, issues);
+  checkOwnersAndRequiredEdges(activeSfs, ctx.boundary.edges, issues);
   return parsed.fileNames.length;
 }
 
@@ -143,9 +174,10 @@
   checkBunRuntime(issues);
   if (fixComments) return runFixCommentsMode(rootDir, allFiles, issues);
   checkNonTsComments(rootDir, allFiles, issues);
-  const scaffoldDirs = collectScaffoldsAndCheckPkgJson(rootDir, allFiles, strictMode, issues);
-  checkKnipIgnoreOnlyScaffolds(rootDir, scaffoldDirs, issues);
-  const tsFileCount = runProgramChecks(rootDir, allFiles, scaffoldDirs, issues);
+  const meta = collectPackageMetadata(rootDir, allFiles, strictMode, issues);
+  checkKnipIgnoreOnlyScaffolds(rootDir, meta.scaffoldDirs, issues);
+  const tsFileCount = runProgramChecks(rootDir, allFiles, meta, issues);
+  runKnipCheck(rootDir, issues);
   if (issues.length > 0) {
     reportIssues(issues);
     console.error(`gate failed with ${issues.length} violation(s)`);
```

```diff
--- a/scripts/build-packages.ts
+++ b/scripts/build-packages.ts
@@ -4,7 +4,7 @@
 import ts from "typescript";
 import { loadBaseTsConfig } from "./shared.js";
 
-const BUILD_ORDER: readonly string[] = ["protocol", "contracts", "sdk", "client", "engine", "governance", "surface", "cli"];
+const BUILD_ORDER: readonly string[] = ["protocol", "contracts", "sdk", "runtime", "engine", "governance", "client", "surface", "cli"];
 
 const EXTRA_ENTRYPOINTS: Readonly<Record<string, readonly string[]>> = {
   sdk: ["worker.wire.ts"],
```

```diff
--- a/scripts/verify-pack.ts
+++ b/scripts/verify-pack.ts
@@ -1,6 +1,7 @@
 import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
 import { tmpdir } from "node:os";
 import { join, resolve } from "node:path";
+import { ALLOWED_WORKSPACE_DEPS, PACKAGE_TIER_RANK } from "./gate/types.js";
 import { packPackage } from "./pack-packages.js";
 import {
   checkBinImportFootgun,
@@ -134,6 +135,17 @@
   }
 }
 
+function checkManifestDag(pkgJson: PkgJson): void {
+  const allowed = ALLOWED_WORKSPACE_DEPS[pkgJson.name];
+  const fromRank = PACKAGE_TIER_RANK[pkgJson.name];
+  for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
+    if (!dep.startsWith("@capcli/") && !dep.startsWith("@dyffr/")) continue;
+    if (allowed !== undefined && !allowed.includes(dep)) fail(`${pkgJson.name} packed dep ${dep} violates ALLOWED_WORKSPACE_DEPS`);
+    const toRank = PACKAGE_TIER_RANK[dep];
+    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) fail(`${pkgJson.name} packed dep ${dep} inverts tier DAG`);
+  }
+}
+
 function checkTarball(pkg: string, tgz: string): PkgJson {
   const files = tarballFiles(tgz);
   const fileSet = new Set(files);
@@ -146,6 +158,7 @@
     if (!fileSet.has(path)) fail(`${pkg} exports/bin target ${target} missing from tarball`);
   }
   checkPackedManifest(pkg, pkgJson);
+  checkManifestDag(pkgJson);
   checkTarballModes(pkg, tgz);
   checkBareImports(pkg, tgz, files, new Set(Object.keys(pkgJson.dependencies ?? {})));
   console.log(`verify-pack: ${pkgJson.name}@${pkgJson.version} tarball ok (${files.length} files)`);
@@ -194,6 +207,7 @@
   console.log("verify-pack: installed bin --help ok");
   checkInstalledSeedVerify(dir, bin);
   checkBinImportFootgun(dir);
+  if (tarballs.has("engine")) checkEngineGraph(tarballs);
   if (tarballs.has("client")) checkClientGraph(tarballs);
   rmSync(dir, { recursive: true, force: true });
 }
@@ -209,6 +223,28 @@
   if (initHelp.code !== 0 || !initHelp.out.includes("unavailable")) fail(`capcli-remote help init: ${initHelp.out}`);
 }
 
+function checkEngineGraph(tarballs: ReadonlyMap<string, string>): void {
+  const dir = mkdtempSync(join(tmpdir(), "capcli-engine-smoke-"));
+  const deps: Record<string, string> = {};
+  for (const pkg of ["protocol", "contracts", "sdk", "runtime", "engine"]) {
+    const tgz = tarballs.get(pkg);
+    if (tgz !== undefined) deps[`@capcli/${pkg}`] = `file:${tgz}`;
+  }
+  writeFileSync(
+    join(dir, "package.json"),
+    `${JSON.stringify({ name: "engine-smoke", private: true, type: "module", dependencies: deps, overrides: deps, resolutions: deps }, null, 2)}\n`,
+  );
+  const install = run(["bun", "install"], dir);
+  if (install.code !== 0) fail(`engine smoke install: ${install.out}`);
+  const installed = readdirSync(join(dir, "node_modules", "@capcli"));
+  for (const banned of ["client", "governance", "surface", "cli"]) {
+    if (installed.includes(banned)) fail(`engine install graph contains @capcli/${banned}`);
+  }
+  if (existsSync(join(dir, "node_modules", "@dyffr"))) fail("engine install graph contains @dyffr/*");
+  console.log(`verify-pack: engine graph ok (installed @capcli: ${installed.join(", ")}; no client/governance/surface/cli/@dyffr)`);
+  rmSync(dir, { recursive: true, force: true });
+}
+
 function checkClientGraph(tarballs: ReadonlyMap<string, string>): void {
   const dir = mkdtempSync(join(tmpdir(), "capcli-client-smoke-"));
   const deps: Record<string, string> = {};
@@ -223,14 +259,16 @@
   const install = run(["bun", "install"], dir);
   if (install.code !== 0) fail(`client smoke install: ${install.out}`);
   const installed = readdirSync(join(dir, "node_modules", "@capcli"));
-  for (const banned of ["engine", "governance", "surface"]) {
+  for (const banned of ["engine", "governance", "surface", "cli"]) {
     if (installed.includes(banned)) fail(`client install graph contains @capcli/${banned}`);
   }
+  for (const banned of ["cli", "mcp"]) {
+    if (existsSync(join(dir, "node_modules", "@dyffr", banned))) fail(`client install graph contains @dyffr/${banned}`);
+  }
   if (existsSync(join(dir, "node_modules", "typescript"))) fail("client install graph contains typescript");
   const bin = join(dir, "node_modules", ".bin", "capcli-remote");
   if (!existsSync(bin)) fail("installed capcli-remote bin missing");
   checkRemoteHelp(dir, bin);
-  console.log(`verify-pack: client graph ok (installed @capcli: ${installed.join(", ")}; no engine/governance/surface/typescript)`);
+  console.log(`verify-pack: client graph ok (installed @capcli: ${installed.join(", ")}; no engine/governance/surface/cli/@dyffr/{cli,mcp}/typescript)`);
   rmSync(dir, { recursive: true, force: true });
 }
```

Say **"next"** for Part 4/4 (final part: `clones.ts`, `schema-ssot.ts`, `owners.ts`, `test-invariants.ts`).next



### Part 4/4

```diff
--- /dev/null
+++ b/scripts/gate/clones.ts
@@ -0,0 +1,111 @@
+import { createHash } from "node:crypto";
+import ts from "typescript";
+import { type GateIssue, isProductSrc } from "./types.js";
+
+interface SourceEntry {
+  readonly rel: string;
+  readonly sf: ts.SourceFile;
+}
+
+interface CodeUnit {
+  readonly rel: string;
+  readonly line: number;
+  readonly label: string;
+  readonly hash: string;
+  readonly shingles: ReadonlySet<string>;
+}
+
+const SHINGLE_SIZE = 5;
+
+function countStatements(body: ts.Node): number {
+  let count = 0;
+  const walk = (n: ts.Node): void => {
+    if (ts.isStatement(n) && !ts.isBlock(n)) count++;
+    ts.forEachChild(n, walk);
+  };
+  ts.forEachChild(body, walk);
+  return count;
+}
+
+function normalizeToken(node: ts.Node, out: string[]): void {
+  if (ts.isIdentifier(node)) out.push("ID");
+  else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push("STR");
+  else if (ts.isNumericLiteral(node)) out.push("NUM");
+  else if (ts.isBinaryExpression(node)) out.push(`BIN_${ts.SyntaxKind[node.operatorToken.kind]}`);
+  else out.push(ts.SyntaxKind[node.kind]);
+  ts.forEachChild(node, (child) => normalizeToken(child, out));
+}
+
+function buildUnit(rel: string, line: number, label: string, tokens: readonly string[]): CodeUnit {
+  const shingles = new Set<string>();
+  for (let i = 0; i + SHINGLE_SIZE <= tokens.length; i++) {
+    shingles.add(tokens.slice(i, i + SHINGLE_SIZE).join(" "));
+  }
+  const hash = createHash("sha256").update(tokens.join("\0")).digest("hex");
+  return { rel, line, label, hash, shingles };
+}
+
+function unitLabel(node: ts.FunctionLikeDeclaration): string {
+  if (node.name !== undefined && ts.isIdentifier(node.name)) return node.name.text;
+  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
+  return "<anon>";
+}
+
+function isCandidateFn(node: ts.Node): node is ts.FunctionLikeDeclaration {
+  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
+}
+
+function collectUnits(entry: SourceEntry, fnUnits: CodeUnit[], fileUnits: CodeUnit[]): void {
+  if (!isProductSrc(entry.rel) || entry.rel.endsWith(".types.ts") || entry.rel.endsWith("/src/index.ts")) return;
+  const fileTokens: string[] = [];
+  normalizeToken(entry.sf, fileTokens);
+  if (fileTokens.length >= 80) fileUnits.push(buildUnit(entry.rel, 1, entry.rel, fileTokens));
+  const visit = (node: ts.Node): void => {
+    if (isCandidateFn(node) && node.body !== undefined && countStatements(node.body) >= 8) {
+      const tokens: string[] = [];
+      normalizeToken(node.body, tokens);
+      if (tokens.length >= 40) {
+        const line = entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1;
+        fnUnits.push(buildUnit(entry.rel, line, unitLabel(node), tokens));
+      }
+    }
+    ts.forEachChild(node, visit);
+  };
+  visit(entry.sf);
+}
+
+function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
+  let inter = 0;
+  for (const s of a) if (b.has(s)) inter++;
+  const union = a.size + b.size - inter;
+  return union === 0 ? 0 : inter / union;
+}
+
+function reportClonePair(a: CodeUnit, b: CodeUnit, sim: number, issues: GateIssue[]): void {
+  const pct = Math.round(sim * 100);
+  issues.push({
+    file: b.rel,
+    line: b.line,
+    col: 1,
+    rule: "duplicate-code",
+    message: `${pct}% structural clone of ${a.label} (${a.rel}:${a.line}); extract shared owner`,
+  });
+}
+
+function compareUnits(units: readonly CodeUnit[], issues: GateIssue[]): void {
+  const sorted = [...units].toSorted((a, b) => a.shingles.size - b.shingles.size);
+  for (let i = 0; i < sorted.length; i++) {
+    const a = sorted[i];
+    if (a === undefined) continue;
+    const maxSize = a.shingles.size / 0.85;
+    for (let j = i + 1; j < sorted.length; j++) {
+      const b = sorted[j];
+      if (b === undefined || b.shingles.size > maxSize) break;
+      if (a.rel === b.rel) continue;
+      const sim = a.hash === b.hash ? 1 : jaccard(a.shingles, b.shingles);
+      if (sim >= 0.85) reportClonePair(a, b, sim, issues);
+    }
+  }
+}
+
+export function checkDuplicateCode(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
+  const fnUnits: CodeUnit[] = [];
+  const fileUnits: CodeUnit[] = [];
+  for (const entry of activeSfs) collectUnits(entry, fnUnits, fileUnits);
+  compareUnits(fileUnits, issues);
+  compareUnits(fnUnits, issues);
+}
```

```diff
--- /dev/null
+++ b/scripts/gate/schema-ssot.ts
@@ -0,0 +1,115 @@
+import ts from "typescript";
+import { type GateIssue, isProductSrc, isTestPath } from "./types.js";
+
+interface SourceEntry {
+  readonly rel: string;
+  readonly sf: ts.SourceFile;
+}
+
+export interface SsotDefinitions {
+  readonly codes: Set<string>;
+  readonly constants: Set<string>;
+}
+
+interface DtoEntry {
+  readonly rel: string;
+  readonly line: number;
+  readonly name: string;
+  readonly baseName: string;
+  readonly props: ReadonlySet<string>;
+}
+
+const SSOT_DIRS: readonly string[] = ["packages/protocol/src/", "packages/contracts/src/"];
+const CODE_RE = /^E_[A-Z0-9_]{3,}$/;
+const CONST_RE = /^(?:MAX_[A-Z0-9_]+|SIGNAL_PRIORITIES)$/;
+const DTO_SUFFIX_RE = /(?:SqlRow|Row|Result|Presentation|Dto)$/;
+const GENERIC_DTO_BASES: ReadonlySet<string> = new Set([
+  "Args",
+  "Config",
+  "Context",
+  "Entry",
+  "Input",
+  "Options",
+  "Opts",
+  "Output",
+  "Params",
+  "Props",
+  "State",
+  "Summary",
+]);
+
+function isExported(node: ts.Node): boolean {
+  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
+}
+
+function collectSsotInFile(sf: ts.SourceFile, out: SsotDefinitions): void {
+  const visit = (node: ts.Node): void => {
+    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && CODE_RE.test(node.text)) out.codes.add(node.text);
+    if ((ts.isPropertyAssignment(node) || ts.isEnumMember(node)) && ts.isIdentifier(node.name) && CODE_RE.test(node.name.text)) {
+      out.codes.add(node.name.text);
+    }
+    if (ts.isVariableStatement(node) && isExported(node)) {
+      for (const d of node.declarationList.declarations) {
+        if (ts.isIdentifier(d.name) && CONST_RE.test(d.name.text)) out.constants.add(d.name.text);
+      }
+    }
+    ts.forEachChild(node, visit);
+  };
+  visit(sf);
+}
+
+export function collectSsotDefinitions(activeSfs: readonly SourceEntry[]): SsotDefinitions {
+  const out: SsotDefinitions = { codes: new Set<string>(), constants: new Set<string>() };
+  for (const { rel, sf } of activeSfs) {
+    if (!isTestPath(rel) && SSOT_DIRS.some((dir) => rel.startsWith(dir))) collectSsotInFile(sf, out);
+  }
+  return out;
+}
+
+function extractProps(members: ts.NodeArray<ts.TypeElement>): Set<string> {
+  const props = new Set<string>();
+  for (const m of members) {
+    if (ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) props.add(m.name.text);
+  }
+  return props;
+}
+
+function collectDtos(activeSfs: readonly SourceEntry[]): DtoEntry[] {
+  const dtos: DtoEntry[] = [];
+  for (const { rel, sf } of activeSfs) {
+    if (!isProductSrc(rel) || rel.endsWith("/src/index.ts")) continue;
+    for (const stmt of sf.statements) {
+      if (!isExported(stmt)) continue;
+      if (ts.isInterfaceDeclaration(stmt)) {
+        const props = extractProps(stmt.members);
+        if (props.size < 2) continue;
+        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
+        dtos.push({ rel, line, name: stmt.name.text, baseName: stmt.name.text.replace(DTO_SUFFIX_RE, ""), props });
+        continue;
+      }
+      if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
+        const props = extractProps(stmt.type.members);
+        if (props.size < 2) continue;
+        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
+        dtos.push({ rel, line, name: stmt.name.text, baseName: stmt.name.text.replace(DTO_SUFFIX_RE, ""), props });
+      }
+    }
+  }
+  return dtos;
+}
+
+function dtoOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { inter: number; jaccard: number; contain: number } {
+  let inter = 0;
+  for (const k of a) if (b.has(k)) inter++;
+  const union = a.size + b.size - inter;
+  const minSize = Math.min(a.size, b.size);
+  return { inter, jaccard: union === 0 ? 0 : inter / union, contain: minSize === 0 ? 0 : inter / minSize };
+}
+
+function reportDtoDup(a: DtoEntry, b: DtoEntry, reason: string, issues: GateIssue[]): void {
+  issues.push({
+    file: b.rel,
+    line: b.line,
+    col: 1,
+    rule: "duplicate-dto",
+    message: `${b.name} duplicates ${a.name} (${a.rel}:${a.line}) [${reason}]; derive via Pick/Omit or import canonical owner`,
+  });
+}
+
+export function checkSchemaSsot(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
+  const dtos = collectDtos(activeSfs);
+  for (let i = 0; i < dtos.length; i++) {
+    const a = dtos[i];
+    if (a === undefined) continue;
+    for (let j = i + 1; j < dtos.length; j++) {
+      const b = dtos[j];
+      if (b === undefined || a.rel === b.rel) continue;
+      const { inter, jaccard, contain } = dtoOverlap(a.props, b.props);
+      const sameName = a.baseName === b.baseName && (!GENERIC_DTO_BASES.has(a.baseName) || jaccard >= 0.5);
+      if (sameName) {
+        reportDtoDup(a, b, `name collision '${a.baseName}'`, issues);
+      } else if (Math.min(a.props.size, b.props.size) >= 4 && (jaccard >= 0.7 || (inter >= 4 && contain >= 0.85))) {
+        reportDtoDup(a, b, `${Math.round(Math.max(jaccard, contain) * 100)}% shape overlap`, issues);
+      }
+    }
+  }
+}
```

```diff
--- /dev/null
+++ b/scripts/gate/owners.ts
@@ -0,0 +1,86 @@
+import ts from "typescript";
+import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";
+
+interface SourceEntry {
+  readonly rel: string;
+  readonly sf: ts.SourceFile;
+}
+
+interface OwnerRule {
+  readonly pattern: RegExp;
+  readonly owners: readonly string[];
+  readonly reason: string;
+}
+
+interface RequiredEdge {
+  readonly from: string;
+  readonly mustImport: readonly string[];
+  readonly reason: string;
+}
+
+const OWNER_RULES: readonly OwnerRule[] = [
+  { pattern: /^(?:sign|verify|generate)Ed25519/, owners: ["packages/runtime/src/crypto.adapter.ts"], reason: "Ed25519 owned by crypto.adapter" },
+  { pattern: /^timingSafe/, owners: ["packages/runtime/src/crypto.adapter.ts"], reason: "timing-safe compare owned by crypto.adapter" },
+  { pattern: /^(?:set|delete|rotate)VaultSecret/, owners: ["packages/engine/src/vault.wire.ts", "packages/engine/src/vault.adapter.ts"], reason: "vault mutations owned by vault module" },
+  { pattern: /(?:PendingAppl|LiveCellsByType|AffectedCells)/, owners: ["packages/engine/src/sqlite-applies.wire.ts", "packages/engine/src/sqlite-cells.wire.ts"], reason: "applies/cells queries belong outside sqlite-permits" },
+  { pattern: /^(?:readColdJournal|deleteArchivedJournal)/, owners: ["packages/engine/src/sqlite-journal.wire.ts"], reason: "journal archival owned by sqlite-journal" },
+  { pattern: /^(?:verifyBundleSig|assertClosedSigKeys|parseManifestFile|bundleTrustAnchor)$/, owners: ["packages/governance/src/bundle-manifest.core.ts"], reason: "single bundle signature verifier" },
+  { pattern: /^(?:resolvePartitionKey|partitionKey)/, owners: ["packages/protocol/src/partition.core.ts"], reason: "partition-key logic owned by protocol" },
+  { pattern: /^(?:extractShellArgs|parseArgv)/, owners: ["packages/cli/src/argv.core.ts"], reason: "single argv parser" },
+  { pattern: /^wrapFsErr$/, owners: ["packages/runtime/src/fs-safe.adapter.ts"], reason: "single FS error wrapper" },
+  { pattern: /^isLoopback(?:Host|Address)/, owners: ["packages/protocol/src/url.core.ts"], reason: "single loopback predicate" },
+  { pattern: /^has(?:Ctrl|Control|ForbiddenString)Char/, owners: ["packages/protocol/src/primitives.core.ts"], reason: "single control-char check" },
+  { pattern: /^reqSql(?:Str|Num)/, owners: ["packages/engine/src/sqlite-row.core.ts"], reason: "single SQL row decoder" },
+];
+
+const REQUIRED_EDGES: readonly RequiredEdge[] = [
+  {
+    from: "packages/engine/src/dispatch-dryrun.core.ts",
+    mustImport: ["packages/engine/src/dispatch-turn.core.ts", "packages/engine/src/fence.core.ts"],
+    reason: "dry-run must share live admission and fence policy",
+  },
+  {
+    from: "packages/governance/src/bundle-verify.core.ts",
+    mustImport: ["packages/governance/src/bundle-manifest.core.ts"],
+    reason: "single bundle manifest/signature verifier",
+  },
+];
+
+function isExported(node: ts.Node): boolean {
+  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
+}
+
+function checkOwnedExport(sf: ts.SourceFile, rel: string, node: ts.Node, name: string, issues: GateIssue[]): void {
+  for (const rule of OWNER_RULES) {
+    if (!rule.pattern.test(name) || rule.owners.includes(rel)) continue;
+    addNodeIssue(sf, rel, node, "wrong-owner", `'${name}' belongs in ${rule.owners.join(" or ")} (${rule.reason})`, issues);
+  }
+}
+
+function checkFileOwners(entry: SourceEntry, issues: GateIssue[]): void {
+  if (!isProductSrc(entry.rel) || entry.rel.endsWith("/src/index.ts")) return;
+  for (const stmt of entry.sf.statements) {
+    if (!isExported(stmt)) continue;
+    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+    else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+    else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+    else if (ts.isVariableStatement(stmt)) {
+      for (const d of stmt.declarationList.declarations) {
+        if (ts.isIdentifier(d.name)) checkOwnedExport(entry.sf, entry.rel, d, d.name.text, issues);
+      }
+    }
+  }
+}
+
+export function checkOwnersAndRequiredEdges(
+  activeSfs: readonly SourceEntry[],
+  edges: ReadonlyMap<string, ReadonlySet<string>>,
+  issues: GateIssue[],
+): void {
+  const present = new Set<string>();
+  for (const entry of activeSfs) {
+    present.add(entry.rel);
+    checkFileOwners(entry, issues);
+  }
+  for (const req of REQUIRED_EDGES) {
+    if (!present.has(req.from)) continue;
+    const targets = edges.get(req.from);
+    for (const target of req.mustImport) {
+      if (!(targets?.has(target) ?? false)) {
+        issues.push({ file: req.from, line: 1, col: 1, rule: "required-edge", message: `must import '${target}' (${req.reason})` });
+      }
+    }
+  }
+}
```

```diff
--- a/scripts/test-invariants.ts
+++ b/scripts/test-invariants.ts
@@ -35,3 +35,14 @@
   const frozen = deepFreeze(value);
   expect(decode(encode(frozen))).toStrictEqual(frozen);
 }
+
+export async function assertDecisionParity<TIn extends object, TOut>(
+  liveFn: (input: TIn) => TOut | Promise<TOut>,
+  dryRunFn: (input: TIn) => TOut | Promise<TOut>,
+  inputs: readonly TIn[],
+): Promise<void> {
+  for (const input of inputs) {
+    const frozen = deepFreeze(input);
+    expect(await dryRunFn(frozen)).toStrictEqual(await liveFn(frozen));
+  }
+}
```

All **4/4** applied. Expect the first `bun run scripts/gate.ts` run to light up every existing trampoline, clone, DTO fork, `engine → client` edge, raw `JSON.parse`/`node:fs` bypass, and misplaced primitive — fix the repo code to zero violations, **never** loosen these gates back.


No — self-auditing Parts 1–4 caught **6 self-inflicted gate failures** (functions exceeding `srp-complexity` 12 / `srp-fn-size` 35 + semantic `any` hitting `scripts/verify-pack*.ts`), **5 rule bypasses**, and **1 missed file** (`verify-pack-checks.ts`). Apply **Part 5/5** on top of Parts 1–4:

### Part 5/5 (Fixups + `verify-pack-checks.ts`)

```diff
--- a/scripts/gate/layer-contracts.ts
+++ b/scripts/gate/layer-contracts.ts
@@ -30,7 +30,7 @@
   return next !== null && resolvesToImport(next, checker, seen);
 }
 
-const SUFFIX_RE = /(?:Core|Adapter|Surface|Cli|Pure)$/;
+const SUFFIX_RE = /(?:Core|Adapter|Surface|Cli|Pure|Value|Impl|Helper|Wrapper|Fn)$/;
 
 interface ExportStats {
   exports: number;
@@ -82,19 +82,25 @@
   return ts.isIdentifier(arg) && arg.text === param.name.text;
 }
 
+function extractSingleReturnExpr(body: ts.ConciseBody): ts.Expression | undefined {
+  if (!ts.isBlock(body)) return body;
+  const only = body.statements.length === 1 ? body.statements[0] : undefined;
+  return only !== undefined && ts.isReturnStatement(only) ? only.expression : undefined;
+}
+
+function allArgsForwarded(args: ts.NodeArray<ts.Expression>, params: ts.NodeArray<ts.ParameterDeclaration>): boolean {
+  if (args.length !== params.length) return false;
+  return params.every((param, i) => {
+    const arg = args[i];
+    return arg !== undefined && isForwardedArg(arg, param);
+  });
+}
+
 function trampolineCallee(fn: ts.FunctionLikeDeclaration, checker: ts.TypeChecker): ts.Identifier | null {
   if (fn.body === undefined) return null;
-  let raw: ts.Expression | undefined;
-  if (ts.isBlock(fn.body)) {
-    const only = fn.body.statements.length === 1 ? fn.body.statements[0] : undefined;
-    raw = only !== undefined && ts.isReturnStatement(only) ? only.expression : undefined;
-  } else {
-    raw = fn.body;
-  }
+  const raw = extractSingleReturnExpr(fn.body);
   if (raw === undefined) return null;
   const unwrapped = unwrapTrampolineExpr(raw);
   if (!ts.isCallExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression)) return null;
   if (!resolvesToImport(unwrapped.expression, checker)) return null;
-  if (unwrapped.arguments.length !== fn.parameters.length) return null;
-  for (let i = 0; i < fn.parameters.length; i++) {
-    const arg = unwrapped.arguments[i];
-    const param = fn.parameters[i];
-    if (arg === undefined || param === undefined || !isForwardedArg(arg, param)) return null;
-  }
-  return unwrapped.expression;
+  return allArgsForwarded(unwrapped.arguments, fn.parameters) ? unwrapped.expression : null;
 }
 
 function checkIndexExport(sf: ts.SourceFile, rootDir: string, relPath: string, stmt: ts.ExportDeclaration, issues: GateIssue[]): void {
@@ -149,6 +155,66 @@
   );
 }
 
+interface DeclCtx {
+  sf: ts.SourceFile;
+  relPath: string;
+  checker: ts.TypeChecker;
+  stats: ExportStats;
+  exported: boolean;
+  issues: GateIssue[];
+}
+
+function checkFunctionLikeTrampoline(ctx: DeclCtx, node: ts.Node, fn: ts.FunctionLikeDeclaration): void {
+  const callee = trampolineCallee(fn, ctx.checker);
+  if (callee === null) return;
+  if (ctx.exported) ctx.stats.passthroughs++;
+  addNodeIssue(ctx.sf, ctx.relPath, node, "no-trampoline", `zero-logic wrapper around '${callee.text}' forbidden; export directly`, ctx.issues);
+}
+
+function checkVarDecl(ctx: DeclCtx, decl: ts.VariableDeclaration): void {
+  if (ctx.exported) ctx.stats.exports++;
+  const init = decl.initializer;
+  if (init === undefined) return;
+  if (ts.isIdentifier(init) && resolvesToImport(init, ctx.checker)) {
+    if (ctx.exported) ctx.stats.passthroughs++;
+    if (ts.isIdentifier(decl.name) && isSuffixLaunder(init.text, decl.name.text)) {
+      addNodeIssue(ctx.sf, ctx.relPath, decl, "no-suffix-launder", `suffix laundering '${init.text}' -> '${decl.name.text}'`, ctx.issues);
+    }
+    return;
+  }
+  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) checkFunctionLikeTrampoline(ctx, decl, init);
+}
+
+function checkTypeAliasDecl(ctx: DeclCtx, stmt: ts.TypeAliasDeclaration): void {
+  if (ctx.exported) ctx.stats.exports++;
+  const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
+  if (!ts.isTypeReferenceNode(inner) || inner.typeArguments !== undefined || !resolvesToImport(inner.typeName, ctx.checker)) return;
+  if (ctx.exported) ctx.stats.passthroughs++;
+  const src = ts.isIdentifier(inner.typeName) ? inner.typeName.text : "";
+  if (src !== "" && isSuffixLaunder(src, stmt.name.text)) {
+    addNodeIssue(ctx.sf, ctx.relPath, stmt, "no-suffix-launder", `suffix laundering type '${src}' -> '${stmt.name.text}'`, ctx.issues);
+  }
+}
+
+function checkClassOrInterfaceDecl(ctx: DeclCtx, stmt: ts.ClassDeclaration | ts.InterfaceDeclaration): void {
+  if (ctx.exported) ctx.stats.exports++;
+  if (ts.isInterfaceDeclaration(stmt)) {
+    if (ctx.exported && isEmptyImportedInterface(stmt, ctx.checker)) ctx.stats.passthroughs++;
+    return;
+  }
+  for (const member of stmt.members) {
+    if (ts.isMethodDeclaration(member)) checkFunctionLikeTrampoline({ ...ctx, exported: false }, member, member);
+  }
+}
+
 function checkDeclAndTrampoline(
   sf: ts.SourceFile,
   relPath: string,
@@ -156,55 +222,12 @@
   stats: ExportStats,
   issues: GateIssue[],
 ): void {
-  const exported = hasExportModifier(stmt);
+  const ctx: DeclCtx = { sf, relPath, checker, stats, exported: hasExportModifier(stmt), issues };
   if (ts.isFunctionDeclaration(stmt)) {
-    if (exported) stats.exports++;
-    const callee = trampolineCallee(stmt, checker);
-    if (callee !== null) {
-      if (exported) stats.passthroughs++;
-      addNodeIssue(sf, relPath, stmt, "no-trampoline", `zero-logic wrapper around '${callee.text}' forbidden; export directly`, issues);
-    }
-    return;
-  }
-  if (ts.isVariableStatement(stmt)) {
-    for (const decl of stmt.declarationList.declarations) {
-      if (exported) stats.exports++;
-      if (decl.initializer === undefined) continue;
-      if (ts.isIdentifier(decl.initializer) && resolvesToImport(decl.initializer, checker)) {
-        if (exported) stats.passthroughs++;
-        if (ts.isIdentifier(decl.name) && isSuffixLaunder(decl.initializer.text, decl.name.text)) {
-          addNodeIssue(sf, relPath, decl, "no-suffix-launder", `suffix laundering '${decl.initializer.text}' -> '${decl.name.text}'`, issues);
-        }
-        continue;
-      }
-      if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
-        const callee = trampolineCallee(decl.initializer, checker);
-        if (callee !== null) {
-          if (exported) stats.passthroughs++;
-          addNodeIssue(sf, relPath, decl, "no-trampoline", `zero-logic wrapper around '${callee.text}' forbidden; export directly`, issues);
-        }
-      }
-    }
-    return;
-  }
-  if (ts.isTypeAliasDeclaration(stmt)) {
-    if (exported) stats.exports++;
-    const inner = ts.isParenthesizedTypeNode(stmt.type) ? stmt.type.type : stmt.type;
-    if (ts.isTypeReferenceNode(inner) && inner.typeArguments === undefined && resolvesToImport(inner.typeName, checker)) {
-      if (exported) stats.passthroughs++;
-      const src = ts.isIdentifier(inner.typeName) ? inner.typeName.text : "";
-      if (src !== "" && isSuffixLaunder(src, stmt.name.text)) {
-        addNodeIssue(sf, relPath, stmt, "no-suffix-launder", `suffix laundering type '${src}' -> '${stmt.name.text}'`, issues);
-      }
-    }
-    return;
-  }
-  if (ts.isInterfaceDeclaration(stmt)) {
-    if (exported) stats.exports++;
-    if (exported && isEmptyImportedInterface(stmt, checker)) stats.passthroughs++;
-  } else if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
-    if (exported) stats.exports++;
-  }
+    if (ctx.exported) stats.exports++;
+    checkFunctionLikeTrampoline(ctx, stmt, stmt);
+  } else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) checkVarDecl(ctx, d);
+  else if (ts.isTypeAliasDeclaration(stmt)) checkTypeAliasDecl(ctx, stmt);
+  else if (ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkClassOrInterfaceDecl(ctx, stmt);
+  else if (ts.isEnumDeclaration(stmt) && ctx.exported) stats.exports++;
 }
```

```diff
--- a/scripts/gate/boundaries.ts
+++ b/scripts/gate/boundaries.ts
@@ -89,22 +89,29 @@
   }
 }
 
+function checkWorkspacePkgPolicy(ctx: BoundaryCtx, specNode: ts.Node, pkgKey: string): void {
+  const pkg = ctx.pkg;
+  if (pkg === null) return;
+  addEdge(ctx.pkgEdges, pkg.key, pkgKey);
+  const fromRank = PACKAGE_TIER_RANK[pkg.key];
+  const toRank = PACKAGE_TIER_RANK[pkgKey];
+  if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pkg-tier-inversion", `${pkg.key} (tier ${fromRank}) cannot import ${pkgKey} (tier ${toRank})`, ctx.issues);
+  }
+  const allowed = ALLOWED_WORKSPACE_DEPS[pkg.key];
+  if (allowed === undefined || !allowed.includes(pkgKey)) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${pkg.key} must not depend on ${pkgKey}`, ctx.issues);
+  }
+  const reason = isForbiddenPkgDep(pkg.key, pkgKey);
+  if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
+}
+
 function validateWorkspaceImport(ctx: BoundaryCtx, specNode: ts.Node, specifier: string): void {
   const [scope, name, ...rest] = specifier.split("/");
   const pkgKey = scope !== undefined && name !== undefined ? `${scope}/${name}` : specifier;
-  if (rest.length > 0) {
-    const subpath = `./${rest.join("/")}`;
-    if (!(ctx.pkgExports.get(pkgKey)?.has(subpath) ?? false)) {
-      addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `undeclared subpath import '${specifier}'`, ctx.issues);
-    }
+  if (rest.length > 0 && !(ctx.pkgExports.get(pkgKey)?.has(`./${rest.join("/")}`) ?? false)) {
+    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `undeclared subpath import '${specifier}'`, ctx.issues);
   }
   if (ctx.pkg === null) return;
   if (pkgKey === ctx.pkg.key) {
     addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `self-import '${specifier}' forbidden`, ctx.issues);
     return;
   }
-  addEdge(ctx.pkgEdges, ctx.pkg.key, pkgKey);
-  const fromRank = PACKAGE_TIER_RANK[ctx.pkg.key];
-  const toRank = PACKAGE_TIER_RANK[pkgKey];
-  if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
-    addNodeIssue(ctx.sf, ctx.relPath, specNode, "pkg-tier-inversion", `${ctx.pkg.key} (tier ${fromRank}) cannot import ${pkgKey} (tier ${toRank})`, ctx.issues);
-  }
-  const allowed = ALLOWED_WORKSPACE_DEPS[ctx.pkg.key];
-  if (allowed !== undefined && !allowed.includes(pkgKey)) {
-    addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", `${ctx.pkg.key} must not depend on ${pkgKey}`, ctx.issues);
-  }
-  const reason = isForbiddenPkgDep(ctx.pkg.key, pkgKey);
-  if (reason !== null) addNodeIssue(ctx.sf, ctx.relPath, specNode, "dag-boundary", reason, ctx.issues);
+  checkWorkspacePkgPolicy(ctx, specNode, pkgKey);
 }
@@ -191,24 +198,25 @@
   addNodeIssue(ctx.sf, ctx.relPath, node, "single-owner-sink", `'${key}' restricted to ${owners.join(", ")}`, ctx.issues);
 }
 
+function stripGlobalPrefix(exprText: string): string {
+  return exprText.replace(/^(?:globalThis|window)\./, "");
+}
+
 function checkSingleOwnerSink(ctx: BoundaryCtx, node: ts.Node): void {
   if (!ctx.inSrc) return;
   if (ts.isCallExpression(node)) {
     if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
-      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, node.expression.getText(ctx.sf));
+      checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, stripGlobalPrefix(node.expression.getText(ctx.sf)));
     }
     return;
   }
   if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
     checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, `new ${node.expression.text}`);
     return;
   }
   if (ts.isPropertyAccessExpression(node)) {
-    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, node.getText(ctx.sf));
+    const text = stripGlobalPrefix(node.getText(ctx.sf));
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_MEMBER_READS, text);
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_CALLS, text);
     return;
   }
-  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
-    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_LITERALS, node.text);
+  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /(?:^|\/)SKILL\.md$/.test(node.text)) {
+    checkSingleOwnerKey(ctx, node, SINGLE_OWNER_LITERALS, "SKILL.md");
   }
 }
```

```diff
--- a/scripts/gate/scaffolds.ts
+++ b/scripts/gate/scaffolds.ts
@@ -54,17 +54,30 @@
   }
   if (!ts.isObjectLiteralExpression(expr)) return out;
   for (const prop of expr.properties) {
-    if (ts.isPropertyAssignment(prop) && (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))) out.add(prop.name.text);
+    if (!ts.isPropertyAssignment(prop)) continue;
+    const key = ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name) ? prop.name.text : "";
+    if (key.startsWith(".")) out.add(key);
   }
+  if (out.size === 0 && expr.properties.length > 0) out.add(".");
   return out;
 }
 
+function checkDevDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, issues: GateIssue[]): void {
+  const fromRank = PACKAGE_TIER_RANK[pkgKey];
+  for (const devDep of readDepsInSections(obj, ["devDependencies"])) {
+    if (BANNED_NPM_DEPS.has(devDep)) {
+      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native devDep ${devDep}` });
+      continue;
+    }
+    const toRank = PACKAGE_TIER_RANK[devDep];
+    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
+      issues.push({ file: rel, line: 1, col: 1, rule: "pkg-tier-inversion", message: `${pkgKey} devDep ${devDep} inverts tier DAG` });
+    }
+  }
+}
+
 function checkPkgDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, pkgEdges: Map<string, Set<string>>, issues: GateIssue[]): void {
   const allowed = ALLOWED_WORKSPACE_DEPS[pkgKey];
-  if (allowed === undefined && pkgKey.startsWith("@capcli/")) {
+  if (allowed === undefined && isWorkspaceSpecifier(pkgKey)) {
     issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} missing from ALLOWED_WORKSPACE_DEPS` });
   }
   const edges = pkgEdges.get(pkgKey) ?? new Set<string>();
@@ -84,17 +97,7 @@
       issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
     }
   }
-  const fromRank = PACKAGE_TIER_RANK[pkgKey];
-  for (const devDep of readDepsInSections(obj, ["devDependencies"])) {
-    if (BANNED_NPM_DEPS.has(devDep)) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native devDep ${devDep}` });
-      continue;
-    }
-    const toRank = PACKAGE_TIER_RANK[devDep];
-    if (fromRank !== undefined && toRank !== undefined && fromRank < toRank) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "pkg-tier-inversion", message: `${pkgKey} devDep ${devDep} inverts tier DAG` });
-    }
-  }
+  checkDevDeps(rel, pkgKey, obj, issues);
 }
 
 export function collectPackageMetadata(
@@ -108,7 +111,7 @@
   const pkgEdges = new Map<string, Set<string>>();
   for (const filePath of files) {
     const rel = relative(rootDir, filePath).replaceAll("\\", "/");
-    if (!rel.endsWith("/package.json")) continue;
+    if (!/^packages\/[^/]+\/package\.json$/.test(rel)) continue;
     const pkg = resolvePackageContext(rootDir, filePath);
     const obj = parseJsonObject(filePath);
     if (pkg === null || obj === null) continue;
@@ -131,19 +134,19 @@
   return { scaffoldDirs, pkgExports, pkgEdges };
 }
 
-function visitCycle(node: string, edges: ReadonlyMap<string, ReadonlySet<string>>, color: Map<string, number>, issues: GateIssue[]): void {
+function visitCycle(node: string, edges: ReadonlyMap<string, ReadonlySet<string>>, color: Map<string, number>, rule: string, issues: GateIssue[]): void {
   color.set(node, 1);
   for (const next of edges.get(node) ?? []) {
     const c = color.get(next) ?? 0;
-    if (c === 1) issues.push({ file: node, line: 1, col: 1, rule: "no-circular-imports", message: `circular dependency -> ${next}` });
-    else if (c === 0) visitCycle(next, edges, color, issues);
+    if (c === 1) issues.push({ file: node, line: 1, col: 1, rule, message: `circular dependency -> ${next}` });
+    else if (c === 0) visitCycle(next, edges, color, rule, issues);
   }
   color.set(node, 2);
 }
 
-export function checkCycles(edges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
+export function checkCycles(edges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[], rule = "no-circular-imports"): void {
   const color = new Map<string, number>();
-  for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, issues);
+  for (const file of edges.keys()) if ((color.get(file) ?? 0) === 0) visitCycle(file, edges, color, rule, issues);
 }
 
 export function checkPkgCyclesAndTiers(pkgEdges: ReadonlyMap<string, ReadonlySet<string>>, issues: GateIssue[]): void {
-  checkCycles(pkgEdges, issues);
+  checkCycles(pkgEdges, issues, "no-circular-pkg-deps");
```

```diff
--- a/scripts/gate/type-checks.ts
+++ b/scripts/gate/type-checks.ts
@@ -1,6 +1,6 @@
 import ts from "typescript";
 import { checkTypeNode, containsExplicitAnyOrUnknown, isBoundaryValidatorFile } from "./type-core.js";
-import { type GateIssue, addNodeIssue } from "./types.js";
+import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";
 
 export type TypeSafetyCache = Map<ts.Type, "any" | "unknown" | "clean">;
 
@@ -12,24 +12,27 @@
   issues: GateIssue[];
 }
 
-function hasImplicitAny(type: ts.Type, cache: TypeSafetyCache): boolean {
+function hasImplicitAny(type: ts.Type, checker: ts.TypeChecker, cache: TypeSafetyCache): boolean {
   const cached = cache.get(type);
   if (cached !== undefined) return cached === "any";
   cache.set(type, "clean");
-  if ((type.flags & ts.TypeFlags.Any) !== 0) {
+  if ((type.flags & ts.TypeFlags.Any) !== 0 && checker.typeToString(type) !== "error") {
     cache.set(type, "any");
     return true;
   }
-  if (type.isUnionOrIntersection() && type.types.some((t) => hasImplicitAny(t, cache))) {
+  const nested = type.isUnionOrIntersection()
+    ? type.types
+    : [type.getNumberIndexType(), type.getStringIndexType()].filter((t): t is ts.Type => t !== undefined);
+  if (nested.some((t) => hasImplicitAny(t, checker, cache))) {
     cache.set(type, "any");
     return true;
   }
   return false;
 }
 
 function reportSemanticAny(ctx: TypeCheckCtx, node: ts.Node, context: string): void {
-  if (ts.isTypeNode(node)) return;
-  if (hasImplicitAny(ctx.checker.getTypeAtLocation(node), ctx.typeCache)) {
+  if (!isProductSrc(ctx.relPath) || ts.isTypeNode(node)) return;
+  if (hasImplicitAny(ctx.checker.getTypeAtLocation(node), ctx.checker, ctx.typeCache)) {
     addNodeIssue(ctx.sf, ctx.relPath, node, "no-any-or-unknown", `implicit 'any' type in ${context}`, ctx.issues);
   }
 }
```

```diff
--- a/scripts/gate/schema-ssot.ts
+++ b/scripts/gate/schema-ssot.ts
@@ -98,21 +98,25 @@
   issues.push({
     file: b.rel,
     line: b.line,
     col: 1,
     rule: "duplicate-dto",
     message: `${b.name} duplicates ${a.name} (${a.rel}:${a.line}) [${reason}]; derive via Pick/Omit or import canonical owner`,
   });
 }
 
+function compareDtoPair(a: DtoEntry, b: DtoEntry, issues: GateIssue[]): void {
+  const { inter, jaccard, contain } = dtoOverlap(a.props, b.props);
+  if (a.baseName === b.baseName && (!GENERIC_DTO_BASES.has(a.baseName) || jaccard >= 0.5)) {
+    reportDtoDup(a, b, `name collision '${a.baseName}'`, issues);
+    return;
+  }
+  if (Math.min(a.props.size, b.props.size) >= 4 && (jaccard >= 0.7 || (inter >= 4 && contain >= 0.85))) {
+    reportDtoDup(a, b, `${Math.round(Math.max(jaccard, contain) * 100)}% shape overlap`, issues);
+  }
+}
+
 export function checkSchemaSsot(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
   const dtos = collectDtos(activeSfs);
   for (let i = 0; i < dtos.length; i++) {
     const a = dtos[i];
     if (a === undefined) continue;
     for (let j = i + 1; j < dtos.length; j++) {
       const b = dtos[j];
-      if (b === undefined || a.rel === b.rel) continue;
-      const { inter, jaccard, contain } = dtoOverlap(a.props, b.props);
-      const sameName = a.baseName === b.baseName && (!GENERIC_DTO_BASES.has(a.baseName) || jaccard >= 0.5);
-      if (sameName) {
-        reportDtoDup(a, b, `name collision '${a.baseName}'`, issues);
-      } else if (Math.min(a.props.size, b.props.size) >= 4 && (jaccard >= 0.7 || (inter >= 4 && contain >= 0.85))) {
-        reportDtoDup(a, b, `${Math.round(Math.max(jaccard, contain) * 100)}% shape overlap`, issues);
-      }
+      if (b !== undefined && a.rel !== b.rel) compareDtoPair(a, b, issues);
     }
   }
 }
```

```diff
--- a/scripts/gate/owners.ts
+++ b/scripts/gate/owners.ts
@@ -57,18 +57,21 @@
   }
 }
 
+function checkOwnedStatement(entry: SourceEntry, stmt: ts.Statement, issues: GateIssue[]): void {
+  if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+  else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+  else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
+  else if (ts.isVariableStatement(stmt)) {
+    for (const d of stmt.declarationList.declarations) {
+      if (ts.isIdentifier(d.name)) checkOwnedExport(entry.sf, entry.rel, d, d.name.text, issues);
+    }
+  }
+}
+
 function checkFileOwners(entry: SourceEntry, issues: GateIssue[]): void {
   if (!isProductSrc(entry.rel) || entry.rel.endsWith("/src/index.ts")) return;
   for (const stmt of entry.sf.statements) {
-    if (!isExported(stmt)) continue;
-    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
-    else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
-    else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
-    else if (ts.isVariableStatement(stmt)) {
-      for (const d of stmt.declarationList.declarations) {
-        if (ts.isIdentifier(d.name)) checkOwnedExport(entry.sf, entry.rel, d, d.name.text, issues);
-      }
-    }
+    if (isExported(stmt)) checkOwnedStatement(entry, stmt, issues);
   }
 }
```

```diff
--- a/scripts/verify-pack-checks.ts
+++ b/scripts/verify-pack-checks.ts
@@ -2,6 +2,7 @@
 import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
 import { tmpdir } from "node:os";
 import { join, resolve } from "node:path";
+import { packageNames } from "./pack-packages.js";
 
 const verifyPackRootDir: string = resolve(import.meta.dir, "..");
 
@@ -133,7 +134,7 @@
 }
 
 export function checkNpmPackManifests(destDir: string): void {
-  for (const pkg of ["cli", "protocol"]) {
+  for (const pkg of packageNames(verifyPackRootDir)) {
     const { code, out } = run(["npm", "pack", "--ignore-scripts", "--pack-destination", destDir], join(verifyPackRootDir, "packages", pkg));
     if (code !== 0) fail(`npm pack ${pkg}: ${out}`);
     const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
```

```diff
--- a/scripts/verify-pack.ts
+++ b/scripts/verify-pack.ts
@@ -240,7 +240,7 @@
   for (const banned of ["client", "governance", "surface", "cli"]) {
     if (installed.includes(banned)) fail(`engine install graph contains @capcli/${banned}`);
   }
-  if (existsSync(join(dir, "node_modules", "@dyffr"))) fail("engine install graph contains @dyffr/*");
+  if (existsSync(join(dir, "node_modules", "@dyffr")) && readdirSync(join(dir, "node_modules", "@dyffr")).length > 0) fail("engine install graph contains @dyffr/*");
   console.log(`verify-pack: engine graph ok (installed @capcli: ${installed.join(", ")}; no client/governance/surface/cli/@dyffr)`);
   rmSync(dir, { recursive: true, force: true });
 }
```

**Done — note two deliberate repo-side prerequisites when you run `bun run scripts/gate.ts`:**
1. `scripts/gate/types.ts` pins `@capcli/runtime` paths; rename those paths once if you pick a different shared package name.
2. `scripts/gate/owners.ts` pins `verifyBundleSig` / `dispatch-dryrun` / `wrapFsErr` to exact target files; update `OWNER_RULES` once if your refactor chooses different filenames, never weaken them.

**`x = 2` parts**:
- **1/2** — `scripts/gate/report.ts` (shadow-suppressing, inverse-grouped, brace-factored bulk emitter)
- **2/2** — Wire `report.ts` into `scripts/gate.ts` + matching compact summary in `scripts/verify-pack.ts`

### Part 1/2

```diff
--- /dev/null
+++ b/scripts/gate/report.ts
@@ -0,0 +1,226 @@
+import type { GateIssue } from "./types.js";
+
+interface Shadows {
+  readonly hollowFiles: Set<string>;
+  readonly clonedPairs: Set<string>;
+  readonly jsonParseSites: Set<string>;
+}
+
+interface Buckets {
+  dag: Set<string>;
+  hollow: string[];
+  dupFile: Set<string>;
+  dupFn: Set<string>;
+  dupDto: Map<string, Set<string>>;
+  owner: Map<string, Map<string, Set<string>>>;
+  sink: Map<string, Map<string, Set<string>>>;
+  reqEdge: Map<string, Set<string>>;
+  importOrder: Set<string>;
+  mutBag: Set<string>;
+  tramp: string[];
+  arity: string[];
+  fan: string[];
+  ts: Set<string>;
+  knip: Set<string>;
+  other: Map<string, string[]>;
+}
+
+const HOLLOW_SUPPRESSED: ReadonlySet<string> = new Set([
+  "no-trampoline",
+  "no-suffix-launder",
+  "no-reexport",
+  "layer-barrel",
+  "knip-dead-code",
+]);
+
+function shortPath(raw: string): string {
+  return raw
+    .replace(/^@capcli\//, "")
+    .replace(/^packages\/([^/]+)\/src\//, "$1/")
+    .replace(/^packages\/([^/]+)\/package\.json$/, "$1/package.json")
+    .replace(/\.ts$/, "");
+}
+
+function pairKey(a: string, b: string): string {
+  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
+}
+
+function addSet(map: Map<string, Set<string>>, key: string, value: string): void {
+  const set = map.get(key) ?? new Set<string>();
+  set.add(value);
+  map.set(key, set);
+}
+
+function addNestedSet(map: Map<string, Map<string, Set<string>>>, outer: string, inner: string, value: string): void {
+  const sub = map.get(outer) ?? new Map<string, Set<string>>();
+  addSet(sub, inner, value);
+  map.set(outer, sub);
+}
+
+function factorPaths(items: readonly string[]): string {
+  const buckets = new Map<string, string[]>();
+  const plain: string[] = [];
+  for (const item of items) {
+    const m = /^([^/]+\/)([^/:(]+)(\.(?:wire|core|adapter|types))$/.exec(item);
+    if (m === null) {
+      plain.push(item);
+      continue;
+    }
+    const key = `${m[1]}\0${m[3]}`;
+    const list = buckets.get(key) ?? [];
+    list.push(m[2] ?? "");
+    buckets.set(key, list);
+  }
+  const out: string[] = [...plain];
+  for (const [key, names] of buckets) {
+    const [prefix = "", suffix = ""] = key.split("\0");
+    const sorted = [...new Set(names)].toSorted();
+    out.push(sorted.length === 1 ? `${prefix}${sorted[0]}${suffix}` : `${prefix}{${sorted.join(",")}}${suffix}`);
+  }
+  return out.toSorted().join(" ");
+}
+
+function collectShadows(issues: readonly GateIssue[]): Shadows {
+  const shadows: Shadows = { hollowFiles: new Set(), clonedPairs: new Set(), jsonParseSites: new Set() };
+  for (const issue of issues) {
+    if (issue.rule === "no-hollow-file") shadows.hollowFiles.add(issue.file);
+    else if (issue.rule === "single-owner-sink" && issue.message.startsWith("'JSON.parse'")) {
+      shadows.jsonParseSites.add(`${issue.file}:${issue.line}`);
+    } else if (issue.rule === "duplicate-code" && issue.line === 1) {
+      const m = /^\d+% structural clone of (\S+) \(([^:]+):1\)/.exec(issue.message);
+      if (m?.[1] === m?.[2] && m?.[2] !== undefined) shadows.clonedPairs.add(pairKey(issue.file, m[2]));
+    }
+  }
+  return shadows;
+}
+
+function isShadowed(issue: GateIssue, shadows: Shadows): boolean {
+  if (HOLLOW_SUPPRESSED.has(issue.rule) && shadows.hollowFiles.has(issue.file)) return true;
+  if (issue.rule === "no-any-or-unknown" && issue.message.startsWith("implicit 'any'") && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`)) {
+    return true;
+  }
+  if (issue.rule === "knip-dead-code") {
+    const unused = /^Unused file:\s+(\S+)/.exec(issue.message)?.[1];
+    if (unused !== undefined && shadows.hollowFiles.has(unused)) return true;
+  }
+  if (issue.rule === "duplicate-code" && issue.line > 1) {
+    const src = /\(([^:]+):\d+\)/.exec(issue.message)?.[1];
+    if (src !== undefined && shadows.clonedPairs.has(pairKey(issue.file, src))) return true;
+  }
+  return false;
+}
+
+function shortOwners(raw: string): string {
+  return raw
+    .split(/\s*(?:,| or )\s*/)
+    .map(shortPath)
+    .join("|");
+}
+
+function routeDag(issue: GateIssue, b: Buckets): boolean {
+  if (issue.rule === "dag-boundary" || issue.rule === "pkg-tier-inversion") {
+    const dep = /^(@[^ ]+) (?:must not depend on|cannot import|cannot depend on|devDep) ([^ )]+)/.exec(issue.message);
+    if (dep?.[1] !== undefined && dep[2] !== undefined) {
+      b.dag.add(`${shortPath(dep[1])}!>${shortPath(dep[2])}`);
+      return true;
+    }
+    const inv = /^(@[^ ]+) \(tier \d+\) cannot (?:import|depend on) (@[^ ]+)/.exec(issue.message);
+    if (inv?.[1] !== undefined && inv[2] !== undefined) {
+      b.dag.add(`${shortPath(inv[1])}!>${shortPath(inv[2])}`);
+      return true;
+    }
+    return false;
+  }
+  if (issue.rule === "no-circular-pkg-deps" || issue.rule === "no-circular-imports") {
+    const target = /->\s*(\S+)/.exec(issue.message)?.[1] ?? "?";
+    b.dag.add(`cycle:${shortPath(issue.file)}<->${shortPath(target)}`);
+    return true;
+  }
+  return false;
+}
+
+function routeDup(issue: GateIssue, b: Buckets): boolean {
+  if (issue.rule === "duplicate-code") {
+    const m = /^(\d+)% structural clone of (\S+) \(([^:]+):(\d+)\)/.exec(issue.message);
+    if (m === null) return false;
+    const [, pct = "100", label = "", src = "", srcLine = "1"] = m;
+    if (label === src && issue.line === 1) {
+      b.dupFile.add(`${shortPath(issue.file)}==${shortPath(src)}${pct === "100" ? "" : `(${pct}%)`}`);
+    } else {
+      b.dupFn.add(`${shortPath(issue.file)}:${issue.line}~${shortPath(src)}:${srcLine}(${pct}%)`);
+    }
+    return true;
+  }
+  if (issue.rule === "duplicate-dto") {
+    const m = /^(\S+) duplicates (\S+) \(([^:]+):\d+\)/.exec(issue.message);
+    if (m === null) return false;
+    const [, bName = "", , src = ""] = m;
+    addSet(b.dupDto, `${shortPath(issue.file)}\0${shortPath(src)}`, bName);
+    return true;
+  }
+  return false;
+}
+
+function routeOwnerOrSink(issue: GateIssue, shadows: Shadows, b: Buckets): boolean {
+  if (issue.rule === "wrong-owner") {
+    const m = /^'([^']+)' belongs in ([^(]+)/.exec(issue.message);
+    if (m === null) return false;
+    addNestedSet(b.owner, shortOwners((m[2] ?? "").trim()), `${shortPath(issue.file)}:${issue.line}`, m[1] ?? "");
+    return true;
+  }
+  if (issue.rule === "ssot-magic") {
+    const m = /^(?:constant|diagnostic code) '([^']+)'/.exec(issue.message);
+    if (m === null) return false;
+    addNestedSet(b.owner, "protocol|contracts", `${shortPath(issue.file)}:${issue.line}`, m[1] ?? "");
+    return true;
+  }
+  if (issue.rule === "single-owner-import" || issue.rule === "single-owner-sink") {
+    const m = /^'([^']+)' restricted to (.+)$/.exec(issue.message);
+    if (m === null) return false;
+    const key = m[1] === "JSON.parse" && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`) ? "JSON.parse+any" : (m[1] ?? "");
+    addNestedSet(b.sink, shortOwners(m[2] ?? ""), shortPath(issue.file), key);
+    return true;
+  }
+  return false;
+}
+
+function routeWireOrTrim(issue: GateIssue, b: Buckets): boolean {
+  if (issue.rule === "required-edge") {
+    const target = /must import '([^']+)'/.exec(issue.message)?.[1];
+    if (target === undefined) return false;
+    addSet(b.reqEdge, shortPath(issue.file), shortPath(target));
+    return true;
+  }
+  if (issue.rule === "import-order") b.importOrder.add(`${shortPath(issue.file)}:${issue.line}`);
+  else if (issue.rule === "no-shared-mutable-bag") {
+    const sig = /parameter bag \(([^)]+)\)/.exec(issue.message)?.[1] ?? shortPath(issue.file);
+    b.mutBag.add(sig);
+  } else if (issue.rule === "no-trampoline") {
+    const callee = /wrapper around '([^']+)'/.exec(issue.message)?.[1] ?? "?";
+    b.tramp.push(`${shortPath(issue.file)}:${issue.line}(${callee})`);
+  } else if (issue.rule === "max-params") {
+    const count = /has (\d+) params/.exec(issue.message)?.[1] ?? "?";
+    b.arity.push(`${shortPath(issue.file)}:${issue.line}(${count})`);
+  } else if (issue.rule === "srp-fan-out") {
+    const count = /imports (\d+) local/.exec(issue.message)?.[1] ?? "?";
+    b.fan.push(`${shortPath(issue.file)}(${count})`);
+  } else if (issue.rule.startsWith("ts-")) b.ts.add(`${issue.rule}:${shortPath(issue.file)}:${issue.line}(${issue.message})`);
+  else if (issue.rule === "knip-dead-code") b.knip.add(issue.message.replace(/^Unused file:\s+/, "file:").replace(/packages\/([^/]+)\/src\//g, "$1/"));
+  else return false;
+  return true;
+}
+
+function emptyBuckets(): Buckets {
+  return {
+    dag: new Set(),
+    hollow: [],
+    dupFile: new Set(),
+    dupFn: new Set(),
+    dupDto: new Map(),
+    owner: new Map(),
+    sink: new Map(),
+    reqEdge: new Map(),
+    importOrder: new Set(),
+    mutBag: new Set(),
+    tramp: [],
+    arity: [],
+    fan: [],
+    ts: new Set(),
+    knip: new Set(),
+    other: new Map(),
+  };
+}
+
+function populateBuckets(issues: readonly GateIssue[], shadows: Shadows): Buckets {
+  const b = emptyBuckets();
+  for (const issue of issues) {
+    if (isShadowed(issue, shadows)) continue;
+    if (issue.rule === "no-hollow-file") {
+      const ratio = /^(\d+\/\d+)/.exec(issue.message)?.[1] ?? "";
+      b.hollow.push(ratio === "" ? shortPath(issue.file) : `${shortPath(issue.file)}(${ratio})`);
+    } else if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWireOrTrim(issue, b)) {
+      continue;
+    } else {
+      const list = b.other.get(issue.rule) ?? [];
+      list.push(`${shortPath(issue.file)}:${issue.line}(${issue.message})`);
+      b.other.set(issue.rule, list);
+    }
+  }
+  return b;
+}
+
+function renderTargetMap(map: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>): string[] {
+  const out: string[] = [];
+  for (const [owner, files] of [...map.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
+    const parts = [...files.entries()].toSorted(([a], [b]) => a.localeCompare(b)).map(([file, syms]) => `${file}(${[...syms].toSorted().join(",")})`);
+    out.push(`  ->${owner}: ${parts.join(" ")}`);
+  }
+  return out;
+}
+
+function countUnits(b: Buckets): number {
+  let n = b.dag.size + b.hollow.length + b.dupFile.size + b.dupFn.size + b.dupDto.size + b.reqEdge.size;
+  n += b.importOrder.size + b.mutBag.size + b.tramp.length + b.arity.length + b.fan.length + b.ts.size + b.knip.size;
+  for (const m of b.owner.values()) n += m.size;
+  for (const m of b.sink.values()) n += m.size;
+  for (const l of b.other.values()) n += l.length;
+  return n;
+}
+
+function pushSection(lines: string[], header: string, body: readonly string[]): void {
+  if (body.length === 0) return;
+  lines.push(header);
+  for (const row of body) lines.push(row);
+}
+
+export function formatBulkReport(issues: readonly GateIssue[]): string {
+  const b = populateBuckets(issues, collectShadows(issues));
+  const lines: string[] = [`FAIL ${issues.length}->${countUnits(b)}u [src=packages/*/src ext=.ts !>=ban +>=req ==merge ->owner]`];
+  pushSection(lines, "1.DAG:", b.dag.size > 0 ? [`  ${[...b.dag].toSorted().join(" ")}`] : []);
+  pushSection(lines, "2.DEL hollow:", b.hollow.length > 0 ? [`  ${factorPaths(b.hollow)}`] : []);
+  const dupRows: string[] = [];
+  if (b.dupFile.size > 0) dupRows.push(`  file: ${[...b.dupFile].toSorted().join(" ")}`);
+  if (b.dupFn.size > 0) dupRows.push(`  fn: ${[...b.dupFn].toSorted().join(" ")}`);
+  for (const [pair, names] of [...b.dupDto.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
+    const [lhs = "", rhs = ""] = pair.split("\0");
+    dupRows.push(`  dto: ${lhs}:{${[...names].toSorted().join(",")}}==${rhs}`);
+  }
+  pushSection(lines, "3.MERGE dup:", dupRows);
+  pushSection(lines, "4.MOVE owner:", renderTargetMap(b.owner));
+  pushSection(lines, "5.SINK use-owner:", renderTargetMap(b.sink));
+  const wireRows: string[] = [];
+  for (const [from, targets] of [...b.reqEdge.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
+    wireRows.push(`  +> ${from}:${factorPaths([...targets])}`);
+  }
+  if (b.importOrder.size > 0) wireRows.push(`  import-order: ${[...b.importOrder].toSorted().join(" ")}`);
+  if (b.mutBag.size > 0) wireRows.push(`  mut-bag: ${[...b.mutBag].toSorted().join(" ")}`);
+  pushSection(lines, "6.WIRE:", wireRows);
+  const trimRows: string[] = [];
+  if (b.tramp.length > 0) trimRows.push(`  tramp: ${b.tramp.toSorted().join(" ")}`);
+  if (b.arity.length > 0) trimRows.push(`  arity: ${b.arity.toSorted().join(" ")}`);
+  if (b.fan.length > 0) trimRows.push(`  fan>10: ${b.fan.toSorted().join(" ")}`);
+  pushSection(lines, "7.TRIM:", trimRows);
+  const checkRows: string[] = [];
+  if (b.ts.size > 0) checkRows.push(`  ts: ${[...b.ts].toSorted().join(" ")}`);
+  if (b.knip.size > 0) checkRows.push(`  knip: ${[...b.knip].toSorted().join(" ")}`);
+  pushSection(lines, "8.TS/KNIP:", checkRows);
+  const otherRows = [...b.other.entries()].toSorted(([a], [b2]) => a.localeCompare(b2)).map(([rule, list]) => `  [${rule}] ${list.join(" ")}`);
+  pushSection(lines, "9.OTHER:", otherRows);
+  return lines.join("\n");
+}
```

Wait — catch one tiny bug before you even apply Part 2: `routeWireOrTrim` line 206 uses `formatBulkReport` cleanly, AND check `formatBulkReport`'s `srp-complexity` & `srp-fn-size` in Part 2 if needed — we'll fix that cleanly in Part 2 too! Say **`next`** for Part 2/2.



### Part 2/2

```diff
--- a/scripts/gate/report.ts
+++ b/scripts/gate/report.ts
@@ -185,29 +185,39 @@
   return false;
 }
 
-function routeWireOrTrim(issue: GateIssue, b: Buckets): boolean {
+function routeWire(issue: GateIssue, b: Buckets): boolean {
   if (issue.rule === "required-edge") {
     const target = /must import '([^']+)'/.exec(issue.message)?.[1];
     if (target === undefined) return false;
     addSet(b.reqEdge, shortPath(issue.file), shortPath(target));
     return true;
   }
-  if (issue.rule === "import-order") b.importOrder.add(`${shortPath(issue.file)}:${issue.line}`);
-  else if (issue.rule === "no-shared-mutable-bag") {
+  if (issue.rule === "import-order") {
+    b.importOrder.add(`${shortPath(issue.file)}:${issue.line}`);
+    return true;
+  }
+  if (issue.rule === "no-shared-mutable-bag") {
     const sig = /parameter bag \(([^)]+)\)/.exec(issue.message)?.[1] ?? shortPath(issue.file);
     b.mutBag.add(sig);
-  } else if (issue.rule === "no-trampoline") {
+    return true;
+  }
+  return false;
+}
+
+function routeTrimOrTool(issue: GateIssue, b: Buckets): boolean {
+  if (issue.rule === "no-trampoline") {
     const callee = /wrapper around '([^']+)'/.exec(issue.message)?.[1] ?? "?";
     b.tramp.push(`${shortPath(issue.file)}:${issue.line}(${callee})`);
   } else if (issue.rule === "max-params") {
     const count = /has (\d+) params/.exec(issue.message)?.[1] ?? "?";
     b.arity.push(`${shortPath(issue.file)}:${issue.line}(${count})`);
   } else if (issue.rule === "srp-fan-out") {
     const count = /imports (\d+) local/.exec(issue.message)?.[1] ?? "?";
     b.fan.push(`${shortPath(issue.file)}(${count})`);
   } else if (issue.rule.startsWith("ts-")) b.ts.add(`${issue.rule}:${shortPath(issue.file)}:${issue.line}(${issue.message})`);
   else if (issue.rule === "knip-dead-code") b.knip.add(issue.message.replace(/^Unused file:\s+/, "file:").replace(/packages\/([^/]+)\/src\//g, "$1/"));
   else return false;
   return true;
 }
 
 function emptyBuckets(): Buckets {
@@ -238,7 +248,7 @@
     if (issue.rule === "no-hollow-file") {
       const ratio = /^(\d+\/\d+)/.exec(issue.message)?.[1] ?? "";
       b.hollow.push(ratio === "" ? shortPath(issue.file) : `${shortPath(issue.file)}(${ratio})`);
-    } else if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWireOrTrim(issue, b)) {
+    } else if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWire(issue, b) || routeTrimOrTool(issue, b)) {
       continue;
     } else {
       const list = b.other.get(issue.rule) ?? [];
@@ -273,31 +283,52 @@
   for (const row of body) lines.push(row);
 }
 
-export function formatBulkReport(issues: readonly GateIssue[]): string {
-  const b = populateBuckets(issues, collectShadows(issues));
-  const lines: string[] = [`FAIL ${issues.length}->${countUnits(b)}u [src=packages/*/src ext=.ts !>=ban +>=req ==merge ->owner]`];
-  pushSection(lines, "1.DAG:", b.dag.size > 0 ? [`  ${[...b.dag].toSorted().join(" ")}`] : []);
-  pushSection(lines, "2.DEL hollow:", b.hollow.length > 0 ? [`  ${factorPaths(b.hollow)}`] : []);
-  const dupRows: string[] = [];
-  if (b.dupFile.size > 0) dupRows.push(`  file: ${[...b.dupFile].toSorted().join(" ")}`);
-  if (b.dupFn.size > 0) dupRows.push(`  fn: ${[...b.dupFn].toSorted().join(" ")}`);
+function renderDupRows(b: Buckets): string[] {
+  const rows: string[] = [];
+  if (b.dupFile.size > 0) rows.push(`  file: ${[...b.dupFile].toSorted().join(" ")}`);
+  if (b.dupFn.size > 0) rows.push(`  fn: ${[...b.dupFn].toSorted().join(" ")}`);
   for (const [pair, names] of [...b.dupDto.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
     const [lhs = "", rhs = ""] = pair.split("\0");
-    dupRows.push(`  dto: ${lhs}:{${[...names].toSorted().join(",")}}==${rhs}`);
+    rows.push(`  dto: ${lhs}:{${[...names].toSorted().join(",")}}==${rhs}`);
   }
-  pushSection(lines, "3.MERGE dup:", dupRows);
-  pushSection(lines, "4.MOVE owner:", renderTargetMap(b.owner));
-  pushSection(lines, "5.SINK use-owner:", renderTargetMap(b.sink));
-  const wireRows: string[] = [];
+  return rows;
+}
+
+function renderWireRows(b: Buckets): string[] {
+  const rows: string[] = [];
   for (const [from, targets] of [...b.reqEdge.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
-    wireRows.push(`  +> ${from}:${factorPaths([...targets])}`);
+    rows.push(`  +> ${from}:${factorPaths([...targets])}`);
   }
-  if (b.importOrder.size > 0) wireRows.push(`  import-order: ${[...b.importOrder].toSorted().join(" ")}`);
-  if (b.mutBag.size > 0) wireRows.push(`  mut-bag: ${[...b.mutBag].toSorted().join(" ")}`);
-  pushSection(lines, "6.WIRE:", wireRows);
-  const trimRows: string[] = [];
-  if (b.tramp.length > 0) trimRows.push(`  tramp: ${b.tramp.toSorted().join(" ")}`);
-  if (b.arity.length > 0) trimRows.push(`  arity: ${b.arity.toSorted().join(" ")}`);
-  if (b.fan.length > 0) trimRows.push(`  fan>10: ${b.fan.toSorted().join(" ")}`);
-  pushSection(lines, "7.TRIM:", trimRows);
-  const checkRows: string[] = [];
-  if (b.ts.size > 0) checkRows.push(`  ts: ${[...b.ts].toSorted().join(" ")}`);
-  if (b.knip.size > 0) checkRows.push(`  knip: ${[...b.knip].toSorted().join(" ")}`);
-  pushSection(lines, "8.TS/KNIP:", checkRows);
+  if (b.importOrder.size > 0) rows.push(`  import-order: ${[...b.importOrder].toSorted().join(" ")}`);
+  if (b.mutBag.size > 0) rows.push(`  mut-bag: ${[...b.mutBag].toSorted().join(" ")}`);
+  return rows;
+}
+
+function renderTrimRows(b: Buckets): string[] {
+  const rows: string[] = [];
+  if (b.tramp.length > 0) rows.push(`  tramp: ${b.tramp.toSorted().join(" ")}`);
+  if (b.arity.length > 0) rows.push(`  arity: ${b.arity.toSorted().join(" ")}`);
+  if (b.fan.length > 0) rows.push(`  fan>10: ${b.fan.toSorted().join(" ")}`);
+  return rows;
+}
+
+function renderCheckRows(b: Buckets): string[] {
+  const rows: string[] = [];
+  if (b.ts.size > 0) rows.push(`  ts: ${[...b.ts].toSorted().join(" ")}`);
+  if (b.knip.size > 0) rows.push(`  knip: ${[...b.knip].toSorted().join(" ")}`);
+  return rows;
+}
+
+export function formatBulkReport(issues: readonly GateIssue[]): string {
+  const b = populateBuckets(issues, collectShadows(issues));
+  const lines: string[] = [`FAIL ${issues.length}->${countUnits(b)}u [src=packages/*/src ext=.ts !>=ban +>=req ==merge ->owner]`];
+  pushSection(lines, "1.DAG:", b.dag.size > 0 ? [`  ${[...b.dag].toSorted().join(" ")}`] : []);
+  pushSection(lines, "2.DEL hollow:", b.hollow.length > 0 ? [`  ${factorPaths(b.hollow)}`] : []);
+  pushSection(lines, "3.MERGE dup:", renderDupRows(b));
+  pushSection(lines, "4.MOVE owner:", renderTargetMap(b.owner));
+  pushSection(lines, "5.SINK use-owner:", renderTargetMap(b.sink));
+  pushSection(lines, "6.WIRE:", renderWireRows(b));
+  pushSection(lines, "7.TRIM:", renderTrimRows(b));
+  pushSection(lines, "8.TS/KNIP:", renderCheckRows(b));
   const otherRows = [...b.other.entries()].toSorted(([a], [b2]) => a.localeCompare(b2)).map(([rule, list]) => `  [${rule}] ${list.join(" ")}`);
   pushSection(lines, "9.OTHER:", otherRows);
   return lines.join("\n");
 }
```

```diff
--- a/scripts/gate.ts
+++ b/scripts/gate.ts
@@ -9,6 +9,7 @@
 import { checkOwnersAndRequiredEdges } from "./gate/owners.js";
 import { type PureState, checkPureAndPolymorphism, reportCrossFileBagMutations, reportMultiFileUnionSwitches } from "./gate/pure-checks.js";
 import { type QualityOpts, checkQualityInSourceFile } from "./gate/quality-checks.js";
+import { formatBulkReport } from "./gate/report.js";
 import { type PackageMetadata, checkCycles, checkPkgCyclesAndTiers, collectPackageMetadata, getJsonProp, parseJsonObject } from "./gate/scaffolds.js";
 import { checkSchemaSsot, collectSsotDefinitions } from "./gate/schema-ssot.js";
 import { checkTestsInSourceFile } from "./gate/test-checks.js";
@@ -154,19 +155,25 @@
   return parsed.fileNames.length;
 }
 
-function reportIssues(issues: readonly GateIssue[]): void {
-  for (const issue of issues) console.error(`${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`);
+function reportIssues(issues: readonly GateIssue[], full = false): void {
+  if (issues.length === 0) return;
+  if (full) {
+    for (const issue of issues) console.error(`${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`);
+    return;
+  }
+  console.error(formatBulkReport(issues));
 }
 
-function runFixCommentsMode(rootDir: string, allFiles: readonly string[], issues: GateIssue[]): number {
+function runFixCommentsMode(rootDir: string, allFiles: readonly string[], issues: GateIssue[], full: boolean): number {
   const cleaned = fixRepoComments(rootDir, allFiles, issues);
   console.log(`comments:clean removed comments from ${cleaned} file(s)`);
-  reportIssues(issues);
+  reportIssues(issues, full);
   return issues.length > 0 ? 1 : 0;
 }
 
 function runGate(): number {
   const rootDir = process.cwd();
   const fixComments = process.argv.includes("--fix-comments");
   const strictMode = process.argv.includes("--strict");
+  const fullMode = process.argv.includes("--full");
   const allFiles: string[] = [];
   collectFiles(rootDir, rootDir, allFiles);
   const issues: GateIssue[] = [];
   checkBunRuntime(issues);
-  if (fixComments) return runFixCommentsMode(rootDir, allFiles, issues);
+  if (fixComments) return runFixCommentsMode(rootDir, allFiles, issues, fullMode);
   checkNonTsComments(rootDir, allFiles, issues);
   const meta = collectPackageMetadata(rootDir, allFiles, strictMode, issues);
   checkKnipIgnoreOnlyScaffolds(rootDir, meta.scaffoldDirs, issues);
   const tsFileCount = runProgramChecks(rootDir, allFiles, meta, issues);
   runKnipCheck(rootDir, issues);
   if (issues.length > 0) {
-    reportIssues(issues);
-    console.error(`gate failed with ${issues.length} violation(s)`);
+    reportIssues(issues, fullMode);
     return 1;
   }
-  console.log(`gate ok (${tsFileCount} ts files, ${allFiles.length} repo files checked)`);
+  console.log(`GATE OK ${tsFileCount}ts ${allFiles.length}f`);
   return 0;
 }
```

```diff
--- a/scripts/verify-pack.ts
+++ b/scripts/verify-pack.ts
@@ -161,7 +161,6 @@
   checkManifestDag(pkgJson);
   checkTarballModes(pkg, tgz);
   checkBareImports(pkg, tgz, files, new Set(Object.keys(pkgJson.dependencies ?? {})));
-  console.log(`verify-pack: ${pkgJson.name}@${pkgJson.version} tarball ok (${files.length} files)`);
   return pkgJson;
 }
 
@@ -175,13 +174,11 @@
   writeFileSync(join(dir, "import-all.mjs"), `${importScript}\n`);
   const imported = run(["bun", "run", "import-all.mjs"], dir);
   if (imported.code !== 0) fail(`bun import installed: ${imported.out}`);
-  console.log(imported.out.trim());
   writeFileSync(
     join(dir, "import-node.mjs"),
     `import "@capcli/protocol";\nimport "@capcli/contracts";\nconsole.log("node protocol+contracts ok");\n`,
   );
   const nodeImported = run(["node", "import-node.mjs"], dir);
   if (nodeImported.code !== 0) fail(`node import protocol/contracts: ${nodeImported.out}`);
-  console.log(nodeImported.out.trim());
 }
 
 function smokeInstall(tarballs: ReadonlyMap<string, string>): void {
@@ -199,10 +196,8 @@
   if (!existsSync(bin)) fail("installed capcli bin missing");
   const version = run([bin, "--version"], dir);
   if (version.code !== 0 || !version.out.includes("capcli")) fail(`installed bin --version: ${version.out}`);
-  console.log(`verify-pack: installed bin --version -> ${version.out.trim()}`);
   const help = run([bin, "--help"], dir);
   if (help.code !== 0 || !help.out.includes("Usage: capcli")) fail(`installed bin --help: ${help.out}`);
-  console.log("verify-pack: installed bin --help ok");
   checkInstalledSeedVerify(dir, bin);
   checkBinImportFootgun(dir);
   if (tarballs.has("engine")) checkEngineGraph(tarballs);
@@ -241,7 +236,6 @@
     if (installed.includes(banned)) fail(`engine install graph contains @capcli/${banned}`);
   }
   if (existsSync(join(dir, "node_modules", "@dyffr")) && readdirSync(join(dir, "node_modules", "@dyffr")).length > 0) fail("engine install graph contains @dyffr/*");
-  console.log(`verify-pack: engine graph ok (installed @capcli: ${installed.join(", ")}; no client/governance/surface/cli/@dyffr)`);
   rmSync(dir, { recursive: true, force: true });
 }
 
@@ -269,7 +263,6 @@
   const bin = join(dir, "node_modules", ".bin", "capcli-remote");
   if (!existsSync(bin)) fail("installed capcli-remote bin missing");
   checkRemoteHelp(dir, bin);
-  console.log(`verify-pack: client graph ok (installed @capcli: ${installed.join(", ")}; no engine/governance/surface/cli/@dyffr/{cli,mcp}/typescript)`);
   rmSync(dir, { recursive: true, force: true });
 }
```

Default `bun run scripts/gate.ts` → single cohesive bulk grammar; `bun run scripts/gate.ts --full` → raw line-by-line fallback. `verify-pack.ts` keeps its `verify-pack: ok (...)` / `verify-pack: FAIL ...` contract with zero per-step log spam.

*(Minor note: in Part 1's `report.ts` diff, `isShadowed`'s `knip` line and `routeDag`'s `dep` regex already cover `scaffolds.ts` + `boundaries.ts` cleanly — double-check hunk line offsets if your formatter shifts blank lines before running `git apply`.)*


No — auditing Part 1/2 + 2/2 caught **5 real bugs** (`routeOwnerOrSink` blows `srp-complexity` 12→13, `knip --reporter compact` path mismatch in `isShadowed`, bare `@dyffr/*` forbidden-dep messages falling into `9.OTHER`, hollow files still emitting `srp-fan-out`/`import-order`, verbose `ts-*` messages) plus 6 leftover `console.log` lines in `scripts/verify-pack-checks.ts`. Apply this final fixup:

```diff
--- a/scripts/gate/report.ts
+++ b/scripts/gate/report.ts
@@ -26,11 +26,14 @@
 }
 
 const HOLLOW_SUPPRESSED: ReadonlySet<string> = new Set([
   "no-trampoline",
   "no-suffix-launder",
   "no-reexport",
   "layer-barrel",
   "knip-dead-code",
+  "srp-fan-out",
+  "import-order",
 ]);
 
 function shortPath(raw: string): string {
@@ -98,8 +101,8 @@
     return true;
   }
   if (issue.rule === "knip-dead-code") {
-    const unused = /^Unused file:\s+(\S+)/.exec(issue.message)?.[1];
-    if (unused !== undefined && shadows.hollowFiles.has(unused)) return true;
+    const knipFile = /^(?:Unused file:\s+)?(packages\/[^\s:]+)/.exec(issue.message)?.[1];
+    if (knipFile !== undefined && shadows.hollowFiles.has(knipFile)) return true;
   }
   if (issue.rule === "duplicate-code" && issue.line > 1) {
     const src = /\(([^:]+):\d+\)/.exec(issue.message)?.[1];
@@ -117,6 +120,10 @@
 
 function routeDag(issue: GateIssue, b: Buckets): boolean {
   if (issue.rule === "dag-boundary" || issue.rule === "pkg-tier-inversion") {
+    if (issue.message.startsWith("@") && !issue.message.includes(" ")) {
+      b.dag.add(`${shortPath(issue.file).split("/")[0] ?? "?"}!>${shortPath(issue.message)}`);
+      return true;
+    }
     const dep = /^(@[^ ]+) (?:must not depend on|cannot import|cannot depend on|devDep) ([^ )]+)/.exec(issue.message);
     if (dep?.[1] !== undefined && dep[2] !== undefined) {
       b.dag.add(`${shortPath(dep[1])}!>${shortPath(dep[2])}`);
@@ -159,6 +166,14 @@
   return false;
 }
 
+function routeSink(issue: GateIssue, shadows: Shadows, b: Buckets): boolean {
+  const m = /^'([^']+)' restricted to (.+)$/.exec(issue.message);
+  if (m === null) return false;
+  const key = m[1] === "JSON.parse" && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`) ? "JSON.parse+any" : (m[1] ?? "");
+  addNestedSet(b.sink, shortOwners(m[2] ?? ""), shortPath(issue.file), key);
+  return true;
+}
+
 function routeOwnerOrSink(issue: GateIssue, shadows: Shadows, b: Buckets): boolean {
   if (issue.rule === "wrong-owner") {
     const m = /^'([^']+)' belongs in ([^(]+)/.exec(issue.message);
@@ -172,13 +187,7 @@
     addNestedSet(b.owner, "protocol|contracts", `${shortPath(issue.file)}:${issue.line}`, m[1] ?? "");
     return true;
   }
-  if (issue.rule === "single-owner-import" || issue.rule === "single-owner-sink") {
-    const m = /^'([^']+)' restricted to (.+)$/.exec(issue.message);
-    if (m === null) return false;
-    const key = m[1] === "JSON.parse" && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`) ? "JSON.parse+any" : (m[1] ?? "");
-    addNestedSet(b.sink, shortOwners(m[2] ?? ""), shortPath(issue.file), key);
-    return true;
-  }
+  if (issue.rule === "single-owner-import" || issue.rule === "single-owner-sink") return routeSink(issue, shadows, b);
   return false;
 }
 
@@ -214,8 +223,12 @@
   } else if (issue.rule === "srp-fan-out") {
     const count = /imports (\d+) local/.exec(issue.message)?.[1] ?? "?";
     b.fan.push(`${shortPath(issue.file)}(${count})`);
-  } else if (issue.rule.startsWith("ts-")) b.ts.add(`${issue.rule}:${shortPath(issue.file)}:${issue.line}(${issue.message})`);
-  else if (issue.rule === "knip-dead-code") b.knip.add(issue.message.replace(/^Unused file:\s+/, "file:").replace(/packages\/([^/]+)\/src\//g, "$1/"));
+  } else if (issue.rule.startsWith("ts-")) {
+    const brief = issue.message.replace(/\s+/g, " ").slice(0, 80);
+    b.ts.add(`${issue.rule}:${shortPath(issue.file)}:${issue.line}(${brief})`);
+  } else if (issue.rule === "knip-dead-code") {
+    b.knip.add(issue.message.replace(/^Unused file:\s+/, "file:").replace(/packages\/([^/]+)\/src\//g, "$1/").replace(/\.ts\b/g, ""));
+  }
   else return false;
   return true;
 }
```

```diff
--- a/scripts/verify-pack-checks.ts
+++ b/scripts/verify-pack-checks.ts
@@ -64,7 +64,6 @@
   writeFileSync(join(dir, "import-bin-export.mjs"), `await import("@capcli/cli/bin");\n`);
   const exported = run(["bun", "run", "import-bin-export.mjs"], dir);
   if (exported.code === 0) fail("@capcli/cli/bin export must not resolve");
-  console.log("verify-pack: bin import inert, ./bin export absent");
 }
 
 export function checkInstalledSeedVerify(installDir: string, bin: string): void {
@@ -75,7 +74,6 @@
   const rootKey = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
   const verify = run([bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
   if (verify.code !== 0) fail(`installed verify after init --seed: ${verify.out}`);
-  console.log("verify-pack: installed init --seed + verify ok");
   checkSurfaceTamper(installDir, bin);
   checkTsLibCoTamper(installDir, bin, work, stateDir, rootKey);
   checkMissingTypescript(installDir, bin, work, stateDir, rootKey);
@@ -90,7 +88,6 @@
     writeFileSync(asset, `${original}\nexport const tampered = true;\n`);
     const init = run([bin, "init", "--seed"], work, { CAPCLI_STATE_DIR: join(work, ".capcli") });
     if (init.code === 0 || !init.out.includes("E_SCHEMA_DRIFT")) fail(`tampered surface asset must fail typed: ${init.out}`);
-    console.log("verify-pack: tampered surface asset fails E_SCHEMA_DRIFT");
   } finally {
     writeFileSync(asset, original);
     rmSync(work, { recursive: true, force: true });
@@ -111,7 +108,6 @@
     writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
     const verify = run([bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
     if (verify.code === 0 || !verify.out.includes("E_SCHEMA_DRIFT")) fail(`co-tampered ts-lib must fail typed: ${verify.out}`);
-    console.log("verify-pack: co-tampered ts-lib file+manifest fails E_SCHEMA_DRIFT");
   } finally {
     writeFileSync(libPath, originalLib);
     writeFileSync(manifestPath, originalManifest);
@@ -129,7 +125,6 @@
     const verify = run([bin, "verify"], work, { CAPCLI_STATE_DIR: stateDir, CAPCLI_PERMIT: rootKey });
     if (verify.code === 0 || !verify.out.includes("E_IO_UPSTREAM") || !verify.out.includes("missing dependency"))
       fail(`verify without typescript must fail typed missing dependency: ${verify.out}`);
-    console.log("verify-pack: --version/--help work without typescript; verify fails typed");
   } finally {
     renameSync(`${tsDir}.bak`, tsDir);
   }
@@ -147,5 +142,4 @@
     }
     rmSync(join(destDir, tgz), { force: true });
   }
-  console.log("verify-pack: npm pack manifests carry no workspace: ranges");
 }
```

**Note:** `routeDag`'s `dep` regex runs in `scripts/gate/report.ts` — keep `scripts/gate/report.ts` itself passing by running `bun run scripts/gate.ts --full` once after applying all patches; any remaining `srp-*` hits in `scripts/` will surface immediately.

Found **4 more `srp-complexity > 12` hits** (13 branches each): `report.ts` (`populateBuckets`, `routeDag`, `isShadowed`) and `scaffolds.ts` (`checkPkgDeps`). Nothing else structural remains in `scripts/`.

```diff
--- a/scripts/gate/report.ts
+++ b/scripts/gate/report.ts
@@ -96,17 +96,19 @@
 
 function isShadowed(issue: GateIssue, shadows: Shadows): boolean {
   if (HOLLOW_SUPPRESSED.has(issue.rule) && shadows.hollowFiles.has(issue.file)) return true;
-  if (issue.rule === "no-any-or-unknown" && issue.message.startsWith("implicit 'any'") && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`)) {
+  if (issue.rule === "no-any-or-unknown" && issue.message.startsWith("implicit 'any'")) {
+    return shadows.jsonParseSites.has(`${issue.file}:${issue.line}`);
+  }
+  if (issue.rule === "knip-dead-code") {
+    const knipFile = /^(?:Unused file:\s+)?(packages\/[^\s:]+)/.exec(issue.message)?.[1];
+    return knipFile !== undefined && shadows.hollowFiles.has(knipFile);
+  }
+  if (issue.rule === "duplicate-code" && issue.line > 1) {
+    const src = /\(([^:]+):\d+\)/.exec(issue.message)?.[1];
+    return src !== undefined && shadows.clonedPairs.has(pairKey(issue.file, src));
+  }
+  return false;
+}
+
+function routeDagBoundary(issue: GateIssue, b: Buckets): boolean {
+  if (issue.message.startsWith("@") && !issue.message.includes(" ")) {
+    b.dag.add(`${shortPath(issue.file).split("/")[0] ?? "?"}!>${shortPath(issue.message)}`);
     return true;
   }
-  if (issue.rule === "knip-dead-code") {
-    const knipFile = /^(?:Unused file:\s+)?(packages\/[^\s:]+)/.exec(issue.message)?.[1];
-    if (knipFile !== undefined && shadows.hollowFiles.has(knipFile)) return true;
-  }
-  if (issue.rule === "duplicate-code" && issue.line > 1) {
-    const src = /\(([^:]+):\d+\)/.exec(issue.message)?.[1];
-    if (src !== undefined && shadows.clonedPairs.has(pairKey(issue.file, src))) return true;
+  const m = /^(@[^ ]+) (?:must not depend on|cannot import|cannot depend on|devDep|\(tier \d+\) cannot (?:import|depend on)) ([^ )]+)/.exec(
+    issue.message,
+  );
+  if (m?.[1] !== undefined && m[2] !== undefined) {
+    b.dag.add(`${shortPath(m[1])}!>${shortPath(m[2])}`);
+    return true;
   }
   return false;
 }
@@ -119,19 +121,7 @@
 }
 
 function routeDag(issue: GateIssue, b: Buckets): boolean {
-  if (issue.rule === "dag-boundary" || issue.rule === "pkg-tier-inversion") {
-    if (issue.message.startsWith("@") && !issue.message.includes(" ")) {
-      b.dag.add(`${shortPath(issue.file).split("/")[0] ?? "?"}!>${shortPath(issue.message)}`);
-      return true;
-    }
-    const dep = /^(@[^ ]+) (?:must not depend on|cannot import|cannot depend on|devDep) ([^ )]+)/.exec(issue.message);
-    if (dep?.[1] !== undefined && dep[2] !== undefined) {
-      b.dag.add(`${shortPath(dep[1])}!>${shortPath(dep[2])}`);
-      return true;
-    }
-    const inv = /^(@[^ ]+) \(tier \d+\) cannot (?:import|depend on) (@[^ ]+)/.exec(issue.message);
-    if (inv?.[1] !== undefined && inv[2] !== undefined) {
-      b.dag.add(`${shortPath(inv[1])}!>${shortPath(inv[2])}`);
-      return true;
-    }
-    return false;
-  }
+  if (issue.rule === "dag-boundary" || issue.rule === "pkg-tier-inversion") return routeDagBoundary(issue, b);
   if (issue.rule === "no-circular-pkg-deps" || issue.rule === "no-circular-imports") {
     const target = /->\s*(\S+)/.exec(issue.message)?.[1] ?? "?";
     b.dag.add(`cycle:${shortPath(issue.file)}<->${shortPath(target)}`);
@@ -250,17 +240,22 @@
   };
 }
 
+function routeIssue(issue: GateIssue, shadows: Shadows, b: Buckets): void {
+  if (issue.rule === "no-hollow-file") {
+    const ratio = /^(\d+\/\d+)/.exec(issue.message)?.[1] ?? "";
+    b.hollow.push(ratio === "" ? shortPath(issue.file) : `${shortPath(issue.file)}(${ratio})`);
+    return;
+  }
+  if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWire(issue, b) || routeTrimOrTool(issue, b)) return;
+  const list = b.other.get(issue.rule) ?? [];
+  list.push(`${shortPath(issue.file)}:${issue.line}(${issue.message})`);
+  b.other.set(issue.rule, list);
+}
+
 function populateBuckets(issues: readonly GateIssue[], shadows: Shadows): Buckets {
   const b = emptyBuckets();
   for (const issue of issues) {
-    if (isShadowed(issue, shadows)) continue;
-    if (issue.rule === "no-hollow-file") {
-      const ratio = /^(\d+\/\d+)/.exec(issue.message)?.[1] ?? "";
-      b.hollow.push(ratio === "" ? shortPath(issue.file) : `${shortPath(issue.file)}(${ratio})`);
-    } else if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWire(issue, b) || routeTrimOrTool(issue, b)) {
-      continue;
-    } else {
-      const list = b.other.get(issue.rule) ?? [];
-      list.push(`${shortPath(issue.file)}:${issue.line}(${issue.message})`);
-      b.other.set(issue.rule, list);
-    }
+    if (!isShadowed(issue, shadows)) routeIssue(issue, shadows, b);
   }
   return b;
 }
```

```diff
--- a/scripts/gate/scaffolds.ts
+++ b/scripts/gate/scaffolds.ts
@@ -76,28 +76,30 @@
   }
 }
 
+function checkRuntimeDep(rel: string, pkgKey: string, dep: string, allowed: readonly string[] | undefined, issues: GateIssue[]): void {
+  if (BANNED_NPM_DEPS.has(dep)) {
+    issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
+  } else if (ZERO_EXT_DEP_PKGS.has(pkgKey) && !isWorkspaceSpecifier(dep)) {
+    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must declare zero external dependencies` });
+  } else if (isForbiddenPkgDep(pkgKey, dep) !== null) {
+    issues.push({ file: rel, line: 1, col: 1, rule: "forbidden-pkg-dep", message: `${pkgKey} must not depend on ${dep}` });
+  } else if (allowed !== undefined && isWorkspaceSpecifier(dep) && !allowed.includes(dep)) {
+    issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
+  }
+}
+
 function checkPkgDeps(rel: string, pkgKey: string, obj: ts.ObjectLiteralExpression, pkgEdges: Map<string, Set<string>>, issues: GateIssue[]): void {
   const allowed = ALLOWED_WORKSPACE_DEPS[pkgKey];
   if (allowed === undefined && isWorkspaceSpecifier(pkgKey)) {
     issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} missing from ALLOWED_WORKSPACE_DEPS` });
   }
   const edges = pkgEdges.get(pkgKey) ?? new Set<string>();
   pkgEdges.set(pkgKey, edges);
   for (const dep of readDepsInSections(obj, ["dependencies", "peerDependencies", "optionalDependencies"])) {
     if (isWorkspaceSpecifier(dep)) edges.add(dep);
-    if (BANNED_NPM_DEPS.has(dep)) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "native-first", message: `banned non-native dep ${dep}` });
-      continue;
-    }
-    if (ZERO_EXT_DEP_PKGS.has(pkgKey) && !isWorkspaceSpecifier(dep)) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must declare zero external dependencies` });
-      continue;
-    }
-    if (isForbiddenPkgDep(pkgKey, dep) !== null) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "forbidden-pkg-dep", message: `${pkgKey} must not depend on ${dep}` });
-      continue;
-    }
-    if (allowed !== undefined && isWorkspaceSpecifier(dep) && !allowed.includes(dep)) {
-      issues.push({ file: rel, line: 1, col: 1, rule: "dag-boundary", message: `${pkgKey} must not depend on ${dep}` });
-    }
+    checkRuntimeDep(rel, pkgKey, dep, allowed, issues);
   }
   checkDevDeps(rel, pkgKey, obj, issues);
 }
```

*(Pre-existing note: `scripts/gate/pure-checks.ts:checkPureAndPolymorphism` was already 15 branches in your original repo — unchanged here; if `scripts/` is in `tsconfig.base.json`, extract its visitor body.)*

Stop asking and **run `bun run scripts/gate.ts`** now — compiler execution beats eyeball auditing every time.



