import type { SourceSpan } from "@capcli/protocol";
import ts from "typescript";
import { foldStaticString } from "./ast-alias.core.js";

export const parseTsSource = (file_path: string, sourceText: string): ts.SourceFile =>
  ts.createSourceFile(file_path, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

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
export const spanOf = (sf: ts.SourceFile, node: ts.Node): SourceSpan => {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { file: sf.fileName, line: pos.line + 1, col: pos.character + 1 };
};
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
export const unwrapExprCore = (expr: ts.Expression): ts.Expression =>
  ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr) ? unwrapExprCore(expr.expression) : expr;
export const hasMutableContainer = (raw: ts.Expression): boolean => {
  const expr = unwrapExprCore(raw);
  if (ts.isObjectLiteralExpression(expr) || ts.isArrayLiteralExpression(expr)) return true;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && MUTABLE_CTOR_NAMES.includes(expr.expression.text)) return true;
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression) || !ts.isIdentifier(expr.expression.expression))
    return false;
  const ns = expr.expression.expression.text;
  const name = expr.expression.name.text;
  if (ns === "Object" && name === "freeze") return isFreezeCallMutable(expr);
  return ns === "Array" && name === "from";
};
const CTX_EFFECT_METHODS: readonly string[] = Object.freeze(["send", "awaitSend", "io", "awaitIo"]);

export interface CtxAliases {
  readonly objects: ReadonlySet<string>;
  readonly methods: ReadonlyMap<string, string>;
}

const memberNameOf = (expr: ts.Expression): string | null => {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isElementAccessExpression(expr)) return foldStaticString(expr.argumentExpression);
  return null;
};

const memberObjectOf = (expr: ts.Expression): ts.Expression | null =>
  ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr) ? expr.expression : null;

const isCtxObjectExpr = (expr: ts.Expression, objects: ReadonlySet<string>): boolean => {
  const unwrapped = unwrapExprCore(expr);
  if (ts.isIdentifier(unwrapped)) return objects.has(unwrapped.text);
  return memberNameOf(unwrapped) === "ctx";
};

const collectNodes = (sf: ts.SourceFile, node: ts.Node): readonly ts.Node[] => [
  node,
  ...node.getChildren(sf).flatMap((child) => collectNodes(sf, child)),
];

const bindingNameText = (name: ts.PropertyName | undefined): string | null =>
  name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null;

interface CtxAliasState {
  readonly objects: ReadonlySet<string>;
  readonly methods: ReadonlyMap<string, string>;
}

const withObject = (state: CtxAliasState, name: string): CtxAliasState =>
  state.objects.has(name) ? state : { objects: new Set([...state.objects, name]), methods: state.methods };

const withMethod = (state: CtxAliasState, name: string, method: string): CtxAliasState =>
  state.methods.get(name) === method ? state : { objects: state.objects, methods: new Map([...state.methods, [name, method]]) };

const applyBinding = (state: CtxAliasState, node: ts.BindingElement): CtxAliasState => {
  if (!ts.isIdentifier(node.name)) return state;
  const prop = bindingNameText(node.propertyName) ?? node.name.text;
  const pattern = node.parent;
  const holder = pattern.parent;
  const init = ts.isVariableDeclaration(holder) ? holder.initializer : undefined;
  if (prop === "ctx" && init === undefined) return withObject(state, node.name.text);
  if (init !== undefined && isCtxObjectExpr(init, state.objects) && CTX_EFFECT_METHODS.includes(prop))
    return withMethod(state, node.name.text, prop);
  if (prop === "ctx" && init !== undefined) return withObject(state, node.name.text);
  return state;
};

const applyDecl = (state: CtxAliasState, node: ts.VariableDeclaration): CtxAliasState => {
  if (!ts.isIdentifier(node.name) || node.initializer === undefined) return state;
  const init = unwrapExprCore(node.initializer);
  if (isCtxObjectExpr(init, state.objects)) return withObject(state, node.name.text);
  const object = memberObjectOf(init);
  const member = memberNameOf(init);
  if (object !== null && member !== null && CTX_EFFECT_METHODS.includes(member) && isCtxObjectExpr(object, state.objects))
    return withMethod(state, node.name.text, member);
  if (ts.isIdentifier(init) && state.methods.has(init.text)) return withMethod(state, node.name.text, state.methods.get(init.text) ?? "");
  return state;
};

const applyAssign = (state: CtxAliasState, node: ts.BinaryExpression): CtxAliasState => {
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(node.left)) return state;
  const decl: ts.VariableDeclaration = ts.factory.createVariableDeclaration(node.left, undefined, undefined, node.right);
  return applyDecl(state, decl);
};

const applyNode = (state: CtxAliasState, node: ts.Node): CtxAliasState => {
  if (ts.isBindingElement(node)) return applyBinding(state, node);
  if (ts.isVariableDeclaration(node)) return applyDecl(state, node);
  if (ts.isBinaryExpression(node)) return applyAssign(state, node);
  return state;
};

export function collectCtxAliasesCore(sf: ts.SourceFile): CtxAliases {
  const nodes = collectNodes(sf, sf);
  let state: CtxAliasState = { objects: new Set<string>(["ctx"]), methods: new Map<string, string>() };
  let changed = true;
  while (changed) {
    const next = nodes.reduce<CtxAliasState>((acc, node) => applyNode(acc, node), state);
    changed = next !== state;
    state = next;
  }
  return state;
}

export function ctxCallMethodCore(node: ts.CallExpression, aliases: CtxAliases): string | null {
  const expr = unwrapExprCore(node.expression);
  if (ts.isIdentifier(expr)) return aliases.methods.get(expr.text) ?? null;
  const object = memberObjectOf(expr);
  const member = memberNameOf(expr);
  if (object === null || member === null || !CTX_EFFECT_METHODS.includes(member)) return null;
  return isCtxObjectExpr(object, aliases.objects) ? member : null;
}

export const isCtxSelfCallCore = (expr: ts.Expression | undefined, aliases: CtxAliases): boolean => {
  if (expr === undefined || !ts.isCallExpression(expr)) return false;
  const callee = unwrapExprCore(expr.expression);
  const object = memberObjectOf(callee);
  return object !== null && memberNameOf(callee) === "self" && isCtxObjectExpr(object, aliases.objects);
};
