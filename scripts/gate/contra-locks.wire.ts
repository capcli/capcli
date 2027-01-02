import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { type SourceEntry, foldStringExpr, moduleSpecifierOf, signatureParamsOf } from "./ast-shared.core.js";
import { type GateIssue, type GateLockCtx, addNodeIssue, isTestPath } from "./types.core.js";

const STORE_LEAK_NAMES: ReadonlySet<string> = new Set([
  "withEngineDb",
  "withStoreDb",
  "inBootTxn",
  "armMirrorWriteLease",
  "disarmMirrorWriteLease",
  "createStoreInternals",
  "registerStoreInternals",
  "assertMirrorSyncVerifiableSync",
]);

const HTTP_PARSER_NAMES: ReadonlySet<string> = new Set([
  "parseRequestLine",
  "splitHeaderLine",
  "parseHeaderLines",
  "parseHead",
  "expectContinue",
  "contentLengthBody",
  "findCrlf",
  "chunkedBody",
  "trailerEnd",
  "finishRequest",
  "parseRawHttpRequest",
  "formatRawHttpResponse",
  "RawHttpParseResult",
  "RawHttpServerDeps",
  "WritableSocket",
  "startRawHttpServer",
]);

const TABLE_CTORS: ReadonlySet<string> = new Set(["Record", "Readonly", "Partial", "Required", "Map", "ReadonlyMap"]);
const IPC_DISPATCH_DIRS: readonly string[] = [
  "packages/engine/src/",
  "packages/wire/src/",
  "packages/io-server/src/",
  "packages/sql-view-server/src/",
];

interface LockCtx extends GateLockCtx {
  readonly ipcMethods: ReadonlySet<string>;
  readonly inEngine: boolean;
  readonly isGateLaw: boolean;
  readonly isTest: boolean;
}

function isGateLawPath(rel: string): boolean {
  return rel.startsWith("scripts/gate/") || rel === "scripts/gate.wire.ts";
}

function resolveRelativeSpecifier(rel: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const parts = rel.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function isTypeOnlyModuleNode(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause === undefined) return false;
    if (clause.isTypeOnly) return true;
    const bindings = clause.namedBindings;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((el) => el.isTypeOnly)
    );
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    const clause = node.exportClause;
    return clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function checkPureCoreRuntime(ctx: LockCtx, node: ts.Node, specifier: string): void {
  if (isTypeOnlyModuleNode(node)) return;
  const match = /^(?:packages|extensions)\/([^/]+)\/src\/[^/]+\.core\.ts$/.exec(ctx.rel);
  if (match === null || match[1] === "runtime") return;
  const resolved = resolveRelativeSpecifier(ctx.rel, specifier);
  const hitsRuntime =
    specifier === "@capcli/runtime" || specifier.startsWith("@capcli/runtime/") || (resolved?.startsWith("packages/runtime/src/") ?? false);
  if (!hitsRuntime) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "pure-core-no-runtime",
    `pure *.core.ts outside packages/runtime cannot import @capcli/runtime, got '${specifier}'`,
    ctx.issues,
  );
}

function checkDeepEngineImport(ctx: LockCtx, node: ts.Node, specifier: string): void {
  if (ctx.inEngine || ctx.isGateLaw) return;
  const resolved = resolveRelativeSpecifier(ctx.rel, specifier);
  const deep = specifier.startsWith("@capcli/engine/") || (resolved?.startsWith("packages/engine/src/") ?? false);
  if (!deep) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-raw-sqlite-store-leak",
    `deep engine import '${specifier}' forbidden outside packages/engine; use the sealed @capcli/engine surface (withReadonlyViewDb)`,
    ctx.issues,
  );
}

function storeLeakNames(ctx: LockCtx): ReadonlySet<string> {
  if (ctx.isTest) return STORE_LEAK_NAMES;
  return new Set([...STORE_LEAK_NAMES, "inImmediateTxn"]);
}

function checkBannedIdentifier(ctx: LockCtx, node: ts.Node): void {
  if (!ts.isIdentifier(node) || ctx.isGateLaw) return;
  if (!ctx.inEngine && storeLeakNames(ctx).has(node.text)) {
    const hint =
      node.text === "inImmediateTxn"
        ? "test seeding outside engine may use inImmediateTxn; product src may not"
        : "sealed store internals stay inside packages/engine";
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-raw-sqlite-store-leak",
      `'${node.text}' forbidden outside packages/engine; ${hint}`,
      ctx.issues,
    );
  }
  if (HTTP_PARSER_NAMES.has(node.text)) {
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-handrolled-http-parser",
      `'${node.text}' is a deleted handrolled HTTP parser symbol; HTTP framing belongs to Bun.serve in packages/runtime`,
      ctx.issues,
    );
  }
}

function isFoldPart(node: ts.Node): boolean {
  const parent: ts.Node | undefined = node.parent;
  if (parent === undefined) return true;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) return true;
  if (ts.isTemplateSpan(parent) || ts.isArrayLiteralExpression(parent)) return true;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return true;
  return false;
}

function checkBannedFoldedString(ctx: LockCtx, node: ts.Node): void {
  if (ctx.isGateLaw || isFoldPart(node)) return;
  const folded = foldStringExpr(node);
  if (folded === null) return;
  if (!ctx.inEngine && (storeLeakNames(ctx).has(folded) || folded === "withDb")) {
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-raw-sqlite-store-leak",
      `'${folded}' forbidden outside packages/engine (string-key evasion)`,
      ctx.issues,
    );
  }
  if (HTTP_PARSER_NAMES.has(folded)) {
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-handrolled-http-parser",
      `'${folded}' is a deleted handrolled HTTP parser symbol (string-key evasion)`,
      ctx.issues,
    );
  }
}

function typeNamesOf(type: ts.Type): ReadonlySet<string> {
  const names = new Set<string>();
  const constituents = type.isUnion() ? type.types : [type];
  for (const constituent of constituents) {
    if (constituent.symbol !== undefined) names.add(constituent.symbol.name);
    if (constituent.aliasSymbol !== undefined) names.add(constituent.aliasSymbol.name);
  }
  return names;
}

function receiverIsEngineStore(ctx: LockCtx, expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "store") return true;
  return typeNamesOf(ctx.checker.getTypeAtLocation(expr)).has("EngineStore");
}

function checkStoreMemberAccess(ctx: LockCtx, node: ts.Node): void {
  if (ctx.inEngine || ctx.isGateLaw) return;
  if (ts.isPropertyAccessExpression(node) && node.name.text === "withDb") {
    addNodeIssue(
      ctx.sf,
      ctx.rel,
      node,
      "no-raw-sqlite-store-leak",
      "'.withDb' forbidden outside packages/engine; raw sqlite access is sealed",
      ctx.issues,
    );
    return;
  }
  let member: { name: string; receiver: ts.Expression } | null = null;
  if (ts.isPropertyAccessExpression(node) && (node.name.text === "session" || node.name.text === "txn")) {
    member = { name: node.name.text, receiver: node.expression };
  } else if (ts.isElementAccessExpression(node)) {
    member = { name: foldStringExpr(node.argumentExpression) ?? "", receiver: node.expression };
  }
  if (member === null || (member.name !== "session" && member.name !== "txn" && member.name !== "withDb")) return;
  if (!receiverIsEngineStore(ctx, member.receiver)) return;
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-raw-sqlite-store-leak",
    `'store.${member.name}' forbidden outside packages/engine; use withReadonlyViewDb`,
    ctx.issues,
  );
}

function checkStoreDestructuring(ctx: LockCtx, node: ts.Node): void {
  if (ctx.inEngine || ctx.isGateLaw || !ts.isVariableDeclaration(node) || node.initializer === undefined) return;
  if (!ts.isObjectBindingPattern(node.name) || !receiverIsEngineStore(ctx, node.initializer)) return;
  for (const element of node.name.elements) {
    const prop = element.propertyName;
    let name: string | null = null;
    if (prop !== undefined && (ts.isIdentifier(prop) || ts.isStringLiteral(prop))) name = prop.text;
    else if (ts.isIdentifier(element.name)) name = element.name.text;
    if (name === "session" || name === "txn" || name === "withDb") {
      addNodeIssue(
        ctx.sf,
        ctx.rel,
        element,
        "no-raw-sqlite-store-leak",
        `destructuring '${name}' off EngineStore forbidden outside packages/engine`,
        ctx.issues,
      );
    }
  }
}

function unwrapTypeNode(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unwrapTypeNode(node.type) : node;
}

function literalUnionOf(ctx: LockCtx, typeNode: ts.TypeNode): readonly string[] | null {
  const node = unwrapTypeNode(typeNode);
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  if (ts.isUnionTypeNode(node)) {
    const literals: string[] = [];
    for (const member of node.types) {
      const inner = unwrapTypeNode(member);
      if (!ts.isLiteralTypeNode(inner) || !ts.isStringLiteral(inner.literal)) return null;
      literals.push(inner.literal.text);
    }
    return literals;
  }
  if (!ts.isTypeReferenceNode(node) && !ts.isTypeOperatorNode(node) && !ts.isIndexedAccessTypeNode(node)) return null;
  const type = ctx.checker.getTypeFromTypeNode(node);
  const constituents = type.isUnion() ? type.types : [type];
  const literals: string[] = [];
  for (const constituent of constituents) {
    if (!constituent.isStringLiteral()) return null;
    literals.push(constituent.value);
  }
  return literals;
}

function isMethodKeyType(ctx: LockCtx, typeNode: ts.TypeNode, minSize: number): boolean {
  const literals = literalUnionOf(ctx, typeNode);
  return literals !== null && literals.length >= minSize && literals.every((literal) => ctx.ipcMethods.has(literal));
}

function aliasTargetType(ctx: LockCtx, node: ts.TypeReferenceNode): ts.TypeNode | null {
  let symbol = ctx.checker.getSymbolAtLocation(node.typeName);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = ctx.checker.getAliasedSymbol(symbol);
  for (const decl of symbol?.getDeclarations() ?? []) {
    if (ts.isTypeAliasDeclaration(decl)) return decl.type;
  }
  return null;
}

function isJcsObjectType(ctx: LockCtx, typeNode: ts.TypeNode, depth: number): boolean {
  const node = unwrapTypeNode(typeNode);
  if (ts.isTypeReferenceNode(node)) {
    if (ts.isIdentifier(node.typeName) && node.typeName.text === "JcsObject") return true;
    if (depth < 4) {
      const target = aliasTargetType(ctx, node);
      if (target !== null && isJcsObjectType(ctx, target, depth + 1)) return true;
    }
  }
  const type = ctx.checker.getTypeFromTypeNode(node);
  if (type.isUnion()) {
    if (type.aliasSymbol?.name === "JcsValue") return false;
    return type.types.some((constituent) => typeNamesOf(constituent).has("JcsObject"));
  }
  if (typeNamesOf(type).has("JcsObject")) return true;
  const indexType = type.getStringIndexType();
  if (indexType === undefined) return false;
  const indexNames = typeNamesOf(indexType);
  return indexNames.has("JcsValue") || indexNames.has("JcsObject") || indexNames.has("JcsPrimitive");
}

function paramsHaveUntypedPair(ctx: LockCtx, params: readonly ts.ParameterDeclaration[]): boolean {
  const hasMethod = params.some((param) => param.type !== undefined && isMethodKeyType(ctx, param.type, 2));
  const hasParams = params.some((param) => param.type !== undefined && isJcsObjectType(ctx, param.type, 0));
  return hasMethod && hasParams;
}

function fnTypeHasJcsObjectParam(ctx: LockCtx, typeNode: ts.TypeNode, depth: number): boolean {
  const node = unwrapTypeNode(typeNode);
  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
    return node.parameters.some((param) => param.type !== undefined && isJcsObjectType(ctx, param.type, 0));
  }
  if (ts.isTypeReferenceNode(node) && depth < 4) {
    const target = aliasTargetType(ctx, node);
    return target !== null && fnTypeHasJcsObjectParam(ctx, target, depth + 1);
  }
  return false;
}

function flagUntypedDispatch(ctx: LockCtx, node: ts.Node, shape: string): void {
  addNodeIssue(
    ctx.sf,
    ctx.rel,
    node,
    "no-untyped-ipc-dispatch",
    `untyped IPC dispatch ${shape} forbidden; handlers key over IpcRequestMap[M]/IpcResponseMap[M], JcsObject params exist only at the generic frame-decode boundary`,
    ctx.issues,
  );
}

function checkDispatchTableArgs(ctx: LockCtx, node: ts.Node, args: readonly ts.TypeNode[]): void {
  const [keyArg, valueArg] = args;
  if (keyArg === undefined) return;
  if (valueArg === undefined) {
    checkDispatchTypeNode(ctx, keyArg);
    return;
  }
  if (isMethodKeyType(ctx, keyArg, 1) && fnTypeHasJcsObjectParam(ctx, valueArg, 0)) flagUntypedDispatch(ctx, node, "handler table");
}

function dispatchTableArgsOf(node: ts.Node): readonly ts.TypeNode[] | null {
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && TABLE_CTORS.has(node.typeName.text))
    return node.typeArguments ?? [];
  if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression) && TABLE_CTORS.has(node.expression.text))
    return node.typeArguments ?? [];
  return null;
}

function checkDispatchTypeNode(ctx: LockCtx, node: ts.Node): void {
  const tableArgs = dispatchTableArgsOf(node);
  if (tableArgs !== null) checkDispatchTableArgs(ctx, node, tableArgs);
  if (ts.isMappedTypeNode(node) && node.type !== undefined && node.typeParameter.constraint !== undefined) {
    if (isMethodKeyType(ctx, node.typeParameter.constraint, 1) && fnTypeHasJcsObjectParam(ctx, node.type, 0)) {
      flagUntypedDispatch(ctx, node, "mapped handler table");
    }
  }
  if (ts.isIndexSignatureDeclaration(node) && fnTypeHasJcsObjectParam(ctx, node.type, 0)) {
    flagUntypedDispatch(ctx, node, "index-signature handler table");
  }
}

function checkDispatchObjectLiteral(ctx: LockCtx, node: ts.Node): void {
  if (!ts.isObjectLiteralExpression(node)) return;
  let hits = 0;
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (key === null || !ctx.ipcMethods.has(key)) continue;
    const value = prop.initializer;
    if (!ts.isArrowFunction(value) && !ts.isFunctionExpression(value)) continue;
    if (value.parameters.some((param) => param.type !== undefined && isJcsObjectType(ctx, param.type, 0))) hits++;
  }
  if (hits >= 2) flagUntypedDispatch(ctx, node, "object-literal handler table");
}

function checkUntypedDispatch(ctx: LockCtx, node: ts.Node): void {
  if (!IPC_DISPATCH_DIRS.some((dir) => ctx.rel.startsWith(dir))) return;
  const params = signatureParamsOf(node);
  if (params !== null && paramsHaveUntypedPair(ctx, params)) flagUntypedDispatch(ctx, node, "handler signature");
  checkDispatchTypeNode(ctx, node);
  checkDispatchObjectLiteral(ctx, node);
}

function collectIpcMethods(entries: readonly SourceEntry[], checker: ts.TypeChecker): ReadonlySet<string> {
  const methods = new Set<string>();
  for (const { sf } of entries) {
    for (const stmt of sf.statements) {
      if (!ts.isTypeAliasDeclaration(stmt) || stmt.name.text !== "IpcMethod") continue;
      const type = checker.getTypeFromTypeNode(stmt.type);
      for (const constituent of type.isUnion() ? type.types : [type]) {
        if (constituent.isStringLiteral()) methods.add(constituent.value);
      }
    }
  }
  return methods;
}

export function checkContraLocks(entries: readonly SourceEntry[], checker: ts.TypeChecker, issues: GateIssue[]): void {
  const ipcMethods = collectIpcMethods(entries, checker);
  if (ipcMethods.size === 0) {
    issues.push({
      file: "packages/protocol/src/protocol.types.ts",
      line: 1,
      col: 1,
      rule: "no-untyped-ipc-dispatch",
      message: "IpcMethod literal union not found in gate program; dispatch lock cannot verify, failing closed",
    });
  }
  for (const { rel, sf } of entries) {
    const ctx: LockCtx = {
      sf,
      rel,
      checker,
      issues,
      ipcMethods,
      inEngine: rel.startsWith("packages/engine/"),
      isGateLaw: isGateLawPath(rel),
      isTest: isTestPath(rel) || rel.includes("/test/"),
    };
    const visit = (node: ts.Node): void => {
      const specifier = moduleSpecifierOf(node, "folded", false);
      if (specifier !== null) {
        checkPureCoreRuntime(ctx, node, specifier);
        checkDeepEngineImport(ctx, node, specifier);
      }
      checkBannedIdentifier(ctx, node);
      checkBannedFoldedString(ctx, node);
      checkStoreMemberAccess(ctx, node);
      checkStoreDestructuring(ctx, node);
      checkUntypedDispatch(ctx, node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

function checkTsconfigPathsObject(rel: string, sf: ts.SourceFile, node: ts.Node, issues: GateIssue[]): void {
  const visit = (current: ts.Node): void => {
    if (
      ts.isPropertyAssignment(current) &&
      current.name.getText(sf).replaceAll('"', "") === "paths" &&
      ts.isObjectLiteralExpression(current.initializer)
    ) {
      for (const prop of current.initializer.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const values = ts.isArrayLiteralExpression(prop.initializer) ? prop.initializer.elements : [prop.initializer];
        for (const value of values) {
          if (!ts.isStringLiteral(value)) continue;
          if (!value.text.replaceAll("\\", "/").split("/").includes("node_modules")) continue;
          const pos = sf.getLineAndCharacterOfPosition(value.getStart(sf));
          issues.push({
            file: rel,
            line: pos.line + 1,
            col: pos.character + 1,
            rule: "no-hardcoded-node-modules-paths",
            message: `tsconfig paths value '${value.text}' hardcodes node_modules; resolve workspace deps through package exports, never relative node_modules paths`,
          });
        }
      }
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
}

export function checkTsconfigPaths(rootDir: string, issues: GateIssue[]): void {
  for (const group of ["packages", "extensions"]) {
    const groupDir = join(rootDir, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const configPath = join(groupDir, entry.name, "tsconfig.json");
      if (!existsSync(configPath)) continue;
      const rel = `${group}/${entry.name}/tsconfig.json`;
      const sf = ts.parseJsonText(configPath, readFileSync(configPath, "utf8"));
      checkTsconfigPathsObject(rel, sf, sf, issues);
    }
  }
}
