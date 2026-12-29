import ts from "typescript";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.core.js";

const BANNED_REFLECTION_IDENTIFIERS: ReadonlySet<string> = new Set(["applyWithArg", "ownPropValue", "createWithDescriptors"]);
const DYFFR_FREE_PACKAGES: ReadonlySet<string> = new Set([
  "protocol",
  "runtime",
  "sdk",
  "wire",
  "ext-sdk",
  "engine",
  "io-server",
  "sql-view-server",
  "governance",
]);

const TABLE_OWNER_WIRE: ReadonlySet<string> = new Set([
  "packages/engine/src/blob.wire.ts",
  "packages/engine/src/cell.wire.ts",
  "packages/engine/src/journal.wire.ts",
  "packages/engine/src/metrics-table.wire.ts",
  "packages/engine/src/permit-table.wire.ts",
  "packages/engine/src/signal.wire.ts",
  "packages/engine/src/store-meta.wire.ts",
  "packages/governance/src/pending-apply.wire.ts",
  "packages/sql-view-server/src/view-table.wire.ts",
]);

const ENGINE_FORBIDDEN_IMPORT_RE = /(?:^|\/)(?:vault|io|webhook|view)(?:-|\.)/;
const VAULT_KEY_LITERAL_PACKAGES: ReadonlySet<string> = new Set([
  "protocol",
  "runtime",
  "sdk",
  "wire",
  "engine",
  "sql-view-server",
  "governance",
  "surface",
]);

function checkKernelImport(sf: ts.SourceFile, relPath: string, pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  if (pkg === "wire" && (specifier.startsWith("node:") || specifier.startsWith("bun:")))
    addNodeIssue(sf, relPath, node, "wire-pure", `packages/wire is pure: zero node:*/bun:* imports, got '${specifier}'`, issues);
  if (pkg === "engine" && ENGINE_FORBIDDEN_IMPORT_RE.test(specifier))
    addNodeIssue(
      sf,
      relPath,
      node,
      "kernel-isolation",
      `capcli-k (engine) holds zero vault/io/webhook/view imports, got '${specifier}'`,
      issues,
    );
  if (pkg === "engine" && (specifier === "@capcli/io-server" || specifier === "@capcli/sql-view-server"))
    addNodeIssue(sf, relPath, node, "kernel-isolation", `capcli-k (engine) must not import '${specifier}'`, issues);
}

function checkKernelLiteral(sf: ts.SourceFile, relPath: string, pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes("vault.key")) {
    if (VAULT_KEY_LITERAL_PACKAGES.has(pkg))
      addNodeIssue(sf, relPath, node, "vault-key-owner", "io-server is the sole vault.key owner; literal forbidden here", issues);
  }
  if (pkg === "sql-view-server" && ts.isPropertyAssignment(node) && node.name.getText(sf) === "readonly") {
    if (node.initializer.kind === ts.SyntaxKind.FalseKeyword)
      addNodeIssue(sf, relPath, node, "sql-view-ro", "sql-view-server opens capcli.db { readonly: true } only", issues);
  }
}

function checkKernelIsolation(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const pkg = relPath.split("/")[1] ?? "";
  const visit = (node: ts.Node): void => {
    checkKernelImport(sf, relPath, pkg, node, issues);
    checkKernelLiteral(sf, relPath, pkg, node, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function checkDiagnosticCodeCount(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (relPath !== "packages/protocol/src/diagnostics.core.ts") return;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "DIAGNOSTIC_CODES" &&
      node.initializer !== undefined
    ) {
      const arr = ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer;
      if (arr !== undefined && ts.isArrayLiteralExpression(arr)) {
        const count = arr.elements.filter(ts.isStringLiteral).length;
        if (count !== 44)
          addNodeIssue(sf, relPath, node, "diagnostic-count", `DIAGNOSTIC_CODES must hold exactly 44 codes, got ${count}`, issues);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function checkDyffrFree(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const pkg = relPath.split("/")[1] ?? "";
  if (!DYFFR_FREE_PACKAGES.has(pkg)) return;
  const lines = sf.text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/dyffr/i.test(lines[i] ?? ""))
      issues.push({
        file: relPath,
        line: i + 1,
        col: 1,
        rule: "dyffr-free",
        message: `'dyffr' identifier/string forbidden in packages/${pkg}/src; the @dyffr edge lives in surface/client only`,
      });
  }
}

function unwrapType(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unwrapType(node.type) : node;
}

function checkParameter(sf: ts.SourceFile, relPath: string, node: ts.ParameterDeclaration, issues: GateIssue[]): void {
  if (node.type !== undefined && unwrapType(node.type).kind === ts.SyntaxKind.NeverKeyword)
    addNodeIssue(sf, relPath, node, "no-never-param", "'(x: never) =>' parameter forbidden; narrow from unknown", issues);
  const innerClockFile = relPath.endsWith(".wire.ts");
  if (!innerClockFile || node.initializer === undefined) return;
  const isNowMsCall =
    ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === "nowMs";
  const isNowMsName = ts.isIdentifier(node.name) && node.name.text === "nowMs";
  if (isNowMsCall || isNowMsName)
    addNodeIssue(
      sf,
      relPath,
      node,
      "clock-law",
      "inner *.wire.ts require explicit nowMs: number (no nowMs = 0, no = nowMs() default); only top-level wire entrypoints call nowMs()",
      issues,
    );
}

function checkTableOwnerRuntimeBindings(sf: ts.SourceFile, relPath: string, node: ts.ImportDeclaration, issues: GateIssue[]): boolean {
  const bindings = node.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return false;
  for (const el of bindings.elements) {
    const name = (el.propertyName ?? el.name).text;
    if (name !== "SqliteSession")
      addNodeIssue(
        sf,
        relPath,
        el,
        "table-owner-import",
        `table-owner wire may import only SqliteSession from @capcli/runtime, not '${name}'`,
        issues,
      );
  }
  return true;
}

function checkTableOwnerImport(sf: ts.SourceFile, relPath: string, node: ts.ImportDeclaration, issues: GateIssue[]): void {
  if (!TABLE_OWNER_WIRE.has(relPath) || !ts.isStringLiteral(node.moduleSpecifier)) return;
  const specifier = node.moduleSpecifier.text;
  if (specifier === "@capcli/protocol") return;
  if (specifier.startsWith("./") && (specifier.endsWith(".types.js") || specifier.endsWith(".core.js"))) return;
  if (specifier === "@capcli/runtime" && checkTableOwnerRuntimeBindings(sf, relPath, node, issues)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "table-owner-import",
    `table-owner wire imports local *.types.ts/*.core.ts, @capcli/protocol, and { SqliteSession } from @capcli/runtime only, got '${specifier}'`,
    issues,
  );
}

function checkTypesRuntimeValues(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!relPath.endsWith(".types.ts")) return;
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) || ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt))
      addNodeIssue(
        sf,
        relPath,
        stmt,
        "types-runtime-value",
        "*.types.ts holds zero runtime values; move implementation to *.core.ts/*.wire.ts",
        issues,
      );
  }
}

function checkIdentifierNode(sf: ts.SourceFile, relPath: string, _pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node)) return;
  if (BANNED_REFLECTION_IDENTIFIERS.has(node.text))
    addNodeIssue(sf, relPath, node, "banned-reflection", `'${node.text}' forbidden; narrow from unknown with explicit decoders`, issues);
}

function checkClockCall(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!TABLE_OWNER_WIRE.has(relPath) || !ts.isCallExpression(node)) return;
  if (ts.isIdentifier(node.expression) && node.expression.text === "nowMs")
    addNodeIssue(sf, relPath, node, "clock-law", "table-owner wire must not call nowMs(); require explicit nowMs: number", issues);
}

const EXT_SDK_SPECIFIER_RE = /^@capcli\/ext-sdk(?:\/|$)/;
const EXT_SDK_FORBIDDEN_IMPORT_RE = /^(?:node:|bun:|cbor|blake3|@dyffr\/|dyffr)/;

function isAssetsPayloadPath(relPath: string): boolean {
  return /^packages\/[^/]+\/assets-src\//.test(relPath);
}

function checkExtSdkSpecifier(sf: ts.SourceFile, relPath: string, node: ts.Node, specifier: string, issues: GateIssue[]): void {
  const inExtSdk = relPath.startsWith("packages/ext-sdk/");
  const inPackage = relPath.startsWith("packages/");
  if (!inExtSdk && inPackage && !isAssetsPayloadPath(relPath) && EXT_SDK_SPECIFIER_RE.test(specifier))
    addNodeIssue(
      sf,
      relPath,
      node,
      "ext-sdk-leaf",
      `@capcli/ext-sdk is a strict leaf: zero imports from the other 11 packages, got '${specifier}' in ${relPath}; profile payloads under assets-src are the sole exception`,
      issues,
    );
  if (inExtSdk && !relPath.startsWith("packages/ext-sdk/test/") && EXT_SDK_FORBIDDEN_IMPORT_RE.test(specifier))
    addNodeIssue(
      sf,
      relPath,
      node,
      "ext-sdk-pure",
      `packages/ext-sdk is pure: zero node:*/bun:*/dyffr/cbor/blake3 imports, got '${specifier}'`,
      issues,
    );
}

function checkExtSdkImports(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      checkExtSdkSpecifier(sf, relPath, node, node.moduleSpecifier.text, issues);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg)) checkExtSdkSpecifier(sf, relPath, node, arg.text, issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const COLLECTION_CTORS: ReadonlySet<string> = new Set(["Map", "Set", "WeakMap", "WeakSet"]);
const SUBSCRIBER_NAME_RE = /(?:subscribers|listeners|waiters|handlers|callbacks)$/i;
const ERROR_WRAPPER_NAMES: ReadonlySet<string> = new Set(["fail", "contractError", "codecFail"]);
const REGISTRY_PARSE_OWNERS: ReadonlySet<string> = new Set([
  "packages/engine/src/store.wire.ts",
  "packages/engine/src/registry.core.ts",
  "packages/governance/src/bundle.wire.ts",
]);
const BUMP_MUTATION_OWNER = "packages/engine/src/store-txn.wire.ts";

const NAME_PARENT_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.MethodSignature,
]);

function hasNameNode(node: ts.Node): node is ts.Node & { readonly name: ts.Node } {
  return NAME_PARENT_KINDS.has(node.kind);
}

function isNamePosition(node: ts.Identifier): boolean {
  return hasNameNode(node.parent) && node.parent.name === node;
}

function checkCoreAsync(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isFunctionLike(node)) return;
  const modifiers = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
  if (modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
    addNodeIssue(
      sf,
      relPath,
      node,
      "core-async",
      "*.core.ts is 100% synchronous; async function/method forbidden, move to *.wire.ts",
      issues,
    );
}

function checkCoreSqlSession(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node) || isNamePosition(node)) return;
  if (node.text !== "StoreSession" && node.text !== "SqliteSession") return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "core-sql-session",
    `*.core.ts must not reference ${node.text}; SQL/session access belongs in *.wire.ts`,
    issues,
  );
}

function checkCoreDbAccess(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "db") return;
  addNodeIssue(sf, relPath, node, "core-sql-session", "*.core.ts must not call db.*; SQL access belongs in *.wire.ts table owners", issues);
}

function checkCoreAsyncAndSql(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!relPath.endsWith(".core.ts")) return;
  checkCoreAsync(sf, relPath, node, issues);
  checkCoreSqlSession(sf, relPath, node, issues);
  checkCoreDbAccess(sf, relPath, node, issues);
}

function containsCollectionNew(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false;
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && COLLECTION_CTORS.has(node.expression.text)) return true;
  let found = false;
  node.forEachChild((child) => {
    if (!found && containsCollectionNew(child)) found = true;
  });
  return found;
}

function isMutableCollectionType(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined || !ts.isTypeReferenceNode(typeNode)) return false;
  const name = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
  return COLLECTION_CTORS.has(name);
}

function isSubscriberCollectionInit(name: string, initializer: ts.Expression | undefined): boolean {
  if (initializer === undefined || !SUBSCRIBER_NAME_RE.test(name)) return false;
  return containsCollectionNew(initializer) || ts.isArrayLiteralExpression(initializer);
}

function enclosingFunctionLike(node: ts.Node): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (ts.isFunctionLike(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}

function referencesName(node: ts.Node, name: string): boolean {
  if (ts.isIdentifier(node) && node.text === name && !isNamePosition(node)) return true;
  let found = false;
  node.forEachChild((child) => {
    if (!found && referencesName(child, name)) found = true;
  });
  return found;
}

function escapingFunctionReferences(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node)) return referencesName(node, name);
  if (ts.isParenthesizedExpression(node)) return escapingFunctionReferences(node.expression, name);
  if (ts.isConditionalExpression(node))
    return escapingFunctionReferences(node.whenTrue, name) || escapingFunctionReferences(node.whenFalse, name);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.some((prop) => {
      if (ts.isPropertyAssignment(prop)) return escapingFunctionReferences(prop.initializer, name);
      if (ts.isMethodDeclaration(prop)) return referencesName(prop, name);
      return false;
    });
  if (ts.isArrayLiteralExpression(node)) return node.elements.some((el) => escapingFunctionReferences(el, name));
  return false;
}

function functionBodyOf(fn: ts.Node): ts.Block | ts.Expression | undefined {
  if (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) return fn.body;
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) return fn.body;
  if (ts.isConstructorDeclaration(fn)) return fn.body;
  return undefined;
}

function collectCapturingLocals(fn: ts.Node, body: ts.Node, name: string): Set<string> {
  const capturingLocals = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (ts.isFunctionLike(node.initializer) && referencesName(node.initializer, name)) capturingLocals.add(node.name.text);
    }
    node.forEachChild(visit);
  };
  visit(body);
  return capturingLocals;
}

function isEscapingAssignment(node: ts.Node, name: string): boolean {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  if (!ts.isPropertyAccessExpression(node.left) && !ts.isElementAccessExpression(node.left)) return false;
  return ts.isFunctionLike(node.right) && referencesName(node.right, name);
}

function closureEscapes(decl: ts.VariableDeclaration, name: string): boolean {
  const fn = enclosingFunctionLike(decl);
  if (fn === null) return false;
  const body = functionBodyOf(fn);
  if (body === undefined) return false;
  const capturingLocals = collectCapturingLocals(fn, body, name);
  let escaped = false;
  const visitBody = (node: ts.Node): void => {
    if (escaped || (node !== fn && ts.isFunctionLike(node))) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      const expr = node.expression;
      escaped = escapingFunctionReferences(expr, name) || [...capturingLocals].some((local) => referencesName(expr, local));
      return;
    }
    if (isEscapingAssignment(node, name)) {
      escaped = true;
      return;
    }
    node.forEachChild(visitBody);
  };
  visitBody(body);
  return escaped;
}

function mutableCollectionIssue(sf: ts.SourceFile, relPath: string, node: ts.Node, message: string, issues: GateIssue[]): void {
  addNodeIssue(sf, relPath, node, "core-mutable-collection", message, issues);
}

function checkClassFieldCollection(sf: ts.SourceFile, relPath: string, node: ts.PropertyDeclaration, issues: GateIssue[]): void {
  if (node.initializer === undefined) return;
  const name = node.name.getText(sf);
  const mutable =
    containsCollectionNew(node.initializer) || isSubscriberCollectionInit(name, node.initializer) || isMutableCollectionType(node.type);
  if (mutable)
    mutableCollectionIssue(
      sf,
      relPath,
      node,
      `*.core.ts class field '${name}' holds a mutable Map/Set/subscriber collection; mutable state belongs in *.wire.ts`,
      issues,
    );
}

function isDirectCollectionNew(initializer: ts.Expression): boolean {
  return ts.isNewExpression(initializer) && ts.isIdentifier(initializer.expression) && COLLECTION_CTORS.has(initializer.expression.text);
}

function checkVariableCollection(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.VariableDeclaration,
  name: string,
  initializer: ts.Expression,
  issues: GateIssue[],
): void {
  const stmt = node.parent.parent;
  const moduleScope = ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent);
  if (moduleScope) {
    const mutable =
      (!isDirectCollectionNew(initializer) && containsCollectionNew(initializer)) ||
      isSubscriberCollectionInit(name, initializer) ||
      isMutableCollectionType(node.type);
    if (mutable)
      mutableCollectionIssue(
        sf,
        relPath,
        node,
        `*.core.ts module-scope '${name}' holds a mutable Map/Set/subscriber collection; zero module state in core`,
        issues,
      );
    return;
  }
  const mutable = containsCollectionNew(initializer) || isSubscriberCollectionInit(name, initializer);
  if (mutable && closureEscapes(node, name))
    mutableCollectionIssue(
      sf,
      relPath,
      node,
      `*.core.ts closure '${name}' captures a mutable Map/Set/subscriber collection in an escaping function; mutable state belongs in *.wire.ts`,
      issues,
    );
}

function checkCoreMutableCollection(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!relPath.endsWith(".core.ts")) return;
  if (ts.isPropertyDeclaration(node)) {
    checkClassFieldCollection(sf, relPath, node, issues);
    return;
  }
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return;
  checkVariableCollection(sf, relPath, node, node.name.text, node.initializer, issues);
}

function checkWireAndTypesAlias(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isTypeAliasDeclaration(node)) return;
  const inWire = relPath.endsWith(".wire.ts");
  if (!inWire && !relPath.endsWith(".types.ts")) return;
  const rhs = unwrapType(node.type);
  if (!ts.isTypeReferenceNode(rhs)) return;
  const target = ts.isIdentifier(rhs.typeName) ? rhs.typeName.text : rhs.typeName.right.text;
  if (target === "ReturnType")
    addNodeIssue(
      sf,
      relPath,
      node,
      "wire-type-alias",
      `type alias '${node.name.text} = ReturnType<...>' forbidden; declare the canonical type in *.types.ts`,
      issues,
    );
  else if (rhs.typeArguments === undefined || rhs.typeArguments.length === 0)
    addNodeIssue(
      sf,
      relPath,
      node,
      "wire-type-alias",
      `pass-through type alias '${node.name.text} = ${target}' forbidden in ${inWire ? "*.wire.ts" : "*.types.ts"}; use the canonical type directly`,
      issues,
    );
}

function isCreateCapcliErrorCall(node: ts.Node): boolean {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createCapcliError";
}

function isErrorWrapperBody(body: ts.Block | ts.Expression): boolean {
  if (isCreateCapcliErrorCall(body)) return true;
  if (!ts.isBlock(body) || body.statements.length !== 1) return false;
  const stmt = body.statements[0];
  if (stmt === undefined || (!ts.isThrowStatement(stmt) && !ts.isReturnStatement(stmt))) return false;
  return stmt.expression !== undefined && isCreateCapcliErrorCall(stmt.expression);
}

function checkErrorWrapper(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !ERROR_WRAPPER_NAMES.has(node.name.text)) return;
  const init = node.initializer;
  if (init === undefined || (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init))) return;
  if (!isErrorWrapperBody(init.body)) return;
  addNodeIssue(
    sf,
    relPath,
    node,
    "error-wrapper",
    `local 1-statement '${node.name.text}' wrapper around createCapcliError forbidden; throw protocol contractError/createCapcliError directly`,
    issues,
  );
}

interface OwnerNameState {
  seen: Set<string>;
}

const OWNER_NAMES: ReadonlySet<string> = new Set(["bumpWriteSeq", "bumpCommitSeq", "parseRegistryJsonCore", "bumpMutationSeq"]);

function isDefinitionName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isClassDeclaration(parent)) return parent.name === node;
  return false;
}

function checkBumpMutationDefinition(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Identifier,
  state: OwnerNameState,
  issues: GateIssue[],
): void {
  if (!isDefinitionName(node) || relPath === BUMP_MUTATION_OWNER || state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(sf, relPath, node, "seq-bump-owner", `bumpMutationSeq is defined solely in ${BUMP_MUTATION_OWNER}`, issues);
}

function checkRegistryParseOwner(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Identifier,
  state: OwnerNameState,
  issues: GateIssue[],
): void {
  if (REGISTRY_PARSE_OWNERS.has(relPath) || relPath.includes("/test/") || state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(
    sf,
    relPath,
    node,
    "registry-parse-owner",
    "parseRegistryJsonCore allowed solely in engine store.wire.ts/registry.core.ts (governance bundle.wire.ts staged-candidate parse allowlisted) and test/; use engine readActiveRegistry(store)",
    issues,
  );
}

function checkBannedBumpName(sf: ts.SourceFile, relPath: string, node: ts.Identifier, state: OwnerNameState, issues: GateIssue[]): void {
  if (state.seen.has(node.text)) return;
  state.seen.add(node.text);
  addNodeIssue(
    sf,
    relPath,
    node,
    "seq-bump-owner",
    `'${node.text}' forbidden; sole sequence bump is bumpMutationSeq in ${BUMP_MUTATION_OWNER}`,
    issues,
  );
}

function checkOwnerIdentifiers(sf: ts.SourceFile, relPath: string, node: ts.Node, state: OwnerNameState, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node) || isNamePosition(node) || !OWNER_NAMES.has(node.text)) return;
  if (node.text === "bumpMutationSeq") checkBumpMutationDefinition(sf, relPath, node, state, issues);
  else if (node.text === "parseRegistryJsonCore") checkRegistryParseOwner(sf, relPath, node, state, issues);
  else checkBannedBumpName(sf, relPath, node, state, issues);
}

export function checkLawInSourceFile(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  checkExtSdkImports(sf, relPath, issues);
  const ownerState: OwnerNameState = { seen: new Set<string>() };
  if (!isProductSrc(relPath)) {
    if (/^(?:packages|extensions)\/[^/]+\/(?:src|test)\//.test(relPath)) {
      const visitTest = (node: ts.Node): void => {
        checkOwnerIdentifiers(sf, relPath, node, ownerState, issues);
        ts.forEachChild(node, visitTest);
      };
      visitTest(sf);
    }
    return;
  }
  checkDyffrFree(sf, relPath, issues);
  checkKernelIsolation(sf, relPath, issues);
  checkDiagnosticCodeCount(sf, relPath, issues);
  checkTypesRuntimeValues(sf, relPath, issues);
  const pkg = relPath.split("/")[1] ?? "";
  const visit = (node: ts.Node): void => {
    checkIdentifierNode(sf, relPath, pkg, node, issues);
    if (node.kind === ts.SyntaxKind.ObjectKeyword)
      addNodeIssue(
        sf,
        relPath,
        node,
        "no-object-type",
        "'object' type forbidden (incl. JcsValue | object); use unknown with narrowing or a named type",
        issues,
      );
    if (ts.isParameter(node)) checkParameter(sf, relPath, node, issues);
    if (ts.isImportDeclaration(node)) checkTableOwnerImport(sf, relPath, node, issues);
    checkClockCall(sf, relPath, node, issues);
    checkCoreAsyncAndSql(sf, relPath, node, issues);
    checkCoreMutableCollection(sf, relPath, node, issues);
    checkWireAndTypesAlias(sf, relPath, node, issues);
    checkErrorWrapper(sf, relPath, node, issues);
    checkOwnerIdentifiers(sf, relPath, node, ownerState, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
