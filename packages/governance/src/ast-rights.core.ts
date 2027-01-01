import { cmpLex } from "@capcli/protocol";
import ts from "typescript";
import { foldStaticString } from "./ast-alias.core.js";
import { type CtxAliases, collectCtxAliasesCore, ctxCallMethodCore, isCtxSelfCallCore, strLit, unwrapExprCore } from "./ast-util.core.js";

const propNameText = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;

const extractPrefetchViewSlots = (obj: ts.ObjectLiteralExpression): readonly string[] => {
  const out: string[] = [];
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const tuple = unwrapExprCore(prop.initializer);
    if (!ts.isArrayLiteralExpression(tuple)) continue;
    const slot = strLit(tuple.elements[0]);
    if (slot !== null) out.push(`view:${slot}`);
  }
  return out;
};

const prefetchSlotsOf = (expr: ts.Expression | undefined): readonly string[] => {
  if (expr === undefined) return [];
  const unwrapped = unwrapExprCore(expr);
  return ts.isObjectLiteralExpression(unwrapped) ? extractPrefetchViewSlots(unwrapped) : [];
};

const ctxSendRights = (node: ts.CallExpression, method: string, aliases: CtxAliases): readonly string[] | null => {
  if (method !== "send" && method !== "awaitSend") return null;
  const arg0 = node.arguments[0];
  const tgt = arg0 === undefined ? null : foldStaticString(arg0);
  if (tgt !== null) return [`emit:${tgt}`];
  return isCtxSelfCallCore(arg0, aliases) ? [] : ["emit:*"];
};

const ctxIoRights = (node: ts.CallExpression, method: string): readonly string[] | null => {
  if (method !== "io" && method !== "awaitIo") return null;
  const res = node.arguments[0] === undefined ? null : foldStaticString(node.arguments[0]);
  const op = node.arguments[1] === undefined ? null : foldStaticString(node.arguments[1]);
  return res !== null && op !== null ? [`io:${res}.${op}`] : ["io:*"];
};

const extractCallRights = (node: ts.CallExpression, aliases: CtxAliases): readonly string[] => {
  const method = ctxCallMethodCore(node, aliases);
  if (method !== null) {
    const send = ctxSendRights(node, method, aliases);
    if (send !== null) return send;
    const io = ctxIoRights(node, method);
    if (io !== null) return io;
  }
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prefetch") return prefetchSlotsOf(node.arguments[0]);
  return [];
};

const selfRights = (node: ts.Node, aliases: CtxAliases): readonly string[] => {
  if (ts.isCallExpression(node)) return extractCallRights(node, aliases);
  if (ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch") {
    return prefetchSlotsOf(node.initializer);
  }
  return [];
};

const collectRights = (sf: ts.SourceFile, node: ts.Node, aliases: CtxAliases): readonly string[] => [
  ...selfRights(node, aliases),
  ...node.getChildren(sf).flatMap((child) => collectRights(sf, child, aliases)),
];

export function inferCellRightsCore(sf: ts.SourceFile): readonly string[] {
  return [...new Set(collectRights(sf, sf, collectCtxAliasesCore(sf)))].sort(cmpLex);
}
