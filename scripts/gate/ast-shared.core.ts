import ts from "typescript";

export interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

export function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

export function walkDescendants(root: ts.Node, visit: (node: ts.Node) => void): void {
  const walk = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(root, walk);
}

export function findAncestor(node: ts.Node, pred: (ancestor: ts.Node) => boolean): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (pred(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}

function foldTemplate(node: ts.TemplateExpression): string | null {
  return node.templateSpans.reduce<string | null>((out, span) => {
    if (out === null) return null;
    const part = foldStringExpr(span.expression);
    return part === null ? null : out + part + span.literal.text;
  }, node.head.text);
}

function foldFromCharCode(node: ts.CallExpression): string | null {
  if (!ts.isPropertyAccessExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return null;
  if (node.expression.expression.text !== "String" || node.expression.name.text !== "fromCharCode") return null;
  const codes = node.arguments.map((a) => (ts.isNumericLiteral(a) ? Number(a.text) : Number.NaN));
  return codes.every((c) => Number.isFinite(c)) ? String.fromCharCode(...codes) : null;
}

function foldJoin(node: ts.CallExpression): string | null {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "join") return null;
  if (!ts.isArrayLiteralExpression(node.expression.expression)) return null;
  const sep = node.arguments[0] === undefined ? "" : foldStringExpr(node.arguments[0]);
  const parts = node.expression.expression.elements.map((el) => foldStringExpr(el));
  return sep !== null && parts.every((part) => part !== null) ? parts.map((part) => part ?? "").join(sep) : null;
}

export function foldStringExpr(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return foldStringExpr(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldStringExpr(node.left);
    const right = foldStringExpr(node.right);
    return left !== null && right !== null ? left + right : null;
  }
  if (ts.isTemplateExpression(node)) return foldTemplate(node);
  if (ts.isCallExpression(node)) return foldFromCharCode(node) ?? foldJoin(node);
  return null;
}

export function declaredModuleSpecifier(node: ts.Node): ts.StringLiteral | undefined {
  if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) return undefined;
  return node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier : undefined;
}

export function moduleSpecifierOf(node: ts.Node, callArg: "literal" | "folded", includeImportType: boolean): string | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return declaredModuleSpecifier(node)?.text ?? null;
  if (includeImportType && ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
    return node.argument.literal.text;
  if (!ts.isCallExpression(node)) return null;
  const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isImport && !isRequire) return null;
  const arg = node.arguments[0];
  if (arg === undefined) return null;
  if (callArg === "folded") return foldStringExpr(arg);
  return ts.isStringLiteral(arg) ? arg.text : null;
}

function isFunctionLikeDecl(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node)
  );
}

export function signatureParamsOf(node: ts.Node): readonly ts.ParameterDeclaration[] | null {
  if (
    (isFunctionLikeDecl(node) && !ts.isGetAccessorDeclaration(node)) ||
    ts.isMethodSignature(node) ||
    ts.isCallSignatureDeclaration(node) ||
    ts.isConstructSignatureDeclaration(node) ||
    ts.isFunctionTypeNode(node) ||
    ts.isConstructorTypeNode(node)
  ) {
    return node.parameters;
  }
  return null;
}
