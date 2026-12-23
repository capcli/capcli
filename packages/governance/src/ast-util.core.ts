import { DIAGNOSTIC_CODE_VERIFY_AST, type Diagnostic, type DiagnosticCode, type SourceSpan, createDiagnostic } from "@capcli/protocol";
import ts from "typescript";

export const normPath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

export const dirOfPath = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};

export const joinPosix = (base: string, rel: string): string => {
  const out: string[] = [];
  for (const s of `${base}/${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};

export const parseTsSource = (filePath: string, sourceText: string): ts.SourceFile =>
  ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

export const strLit = (node: ts.Expression | undefined): string | null =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

export const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);

const MUTABLE_CTOR_NAMES: readonly string[] = Object.freeze([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Array",
  "Uint8Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
]);
const spanOf = (sf: ts.SourceFile, node: ts.Node): SourceSpan => {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { file: sf.fileName, line: pos.line + 1, col: pos.character + 1 };
};
export const diagAt = (sf: ts.SourceFile, node: ts.Node, code: DiagnosticCode, remedy: string): Diagnostic =>
  createDiagnostic({ code, remedy, culprit: "cell", span: spanOf(sf, node) });
export const astDiagAt = (sf: ts.SourceFile, node: ts.Node, remedy: string): Diagnostic =>
  diagAt(sf, node, DIAGNOSTIC_CODE_VERIFY_AST, remedy);
export const hasAsyncMod = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false);
const isInTypePos = (node: ts.Node): boolean => {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
};
const isDeclNameSlot = (node: ts.Identifier): boolean => {
  const p = node.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === node) ||
    (ts.isPropertyAssignment(p) && p.name === node) ||
    (ts.isBindingElement(p) && p.propertyName === node) ||
    (ts.isMethodDeclaration(p) && p.name === node)
  );
};
const isSpecNameSlot = (node: ts.Identifier): boolean => {
  const p = node.parent;
  return (
    (ts.isPropertySignature(p) && p.name === node) ||
    (ts.isImportSpecifier(p) && p.propertyName === node) ||
    (ts.isExportSpecifier(p) && p.propertyName === node)
  );
};
export const isNonRefIdent = (node: ts.Identifier): boolean => isDeclNameSlot(node) || isSpecNameSlot(node) || isInTypePos(node);
const isFreezeCallMutable = (expr: ts.CallExpression): boolean => {
  const arg = expr.arguments[0];
  if (arg === undefined) return false;
  if (ts.isArrayLiteralExpression(arg)) return arg.elements.some((el) => !ts.isLiteralExpression(el));
  if (ts.isObjectLiteralExpression(arg))
    return arg.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer));
  return hasMutableContainer(arg);
};
const unwrapExpr = (expr: ts.Expression): ts.Expression =>
  ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr) ? unwrapExpr(expr.expression) : expr;
export const hasMutableContainer = (raw: ts.Expression): boolean => {
  const expr = unwrapExpr(raw);
  if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return true;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && MUTABLE_CTOR_NAMES.includes(expr.expression.text)) return true;
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression) || !ts.isIdentifier(expr.expression.expression))
    return false;
  const ns = expr.expression.expression.text;
  const name = expr.expression.name.text;
  if (ns === "Object" && name === "freeze") return isFreezeCallMutable(expr);
  return ns === "Array" && name === "from";
};
