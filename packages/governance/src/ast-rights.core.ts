import { cmpLex } from "@capcli/protocol";
import ts from "typescript";
import { parseTsSource, strLit, unwrapExprCore } from "./ast-util.core.js";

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

const isSelfCall = (expr: ts.Expression | undefined): boolean =>
  expr !== undefined && ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "self";

const ctxSendRights = (node: ts.CallExpression, obj: ts.Expression, method: string): readonly string[] | null => {
  if (!ts.isIdentifier(obj) || obj.text !== "ctx" || (method !== "send" && method !== "awaitSend")) return null;
  const tgt = strLit(node.arguments[0]);
  if (tgt !== null) return [`emit:${tgt}`];
  return isSelfCall(node.arguments[0]) ? [] : ["emit:*"];
};

const ctxIoRights = (node: ts.CallExpression, obj: ts.Expression, method: string): readonly string[] | null => {
  if (!ts.isIdentifier(obj) || obj.text !== "ctx" || (method !== "io" && method !== "awaitIo")) return null;
  const res = strLit(node.arguments[0]);
  const op = strLit(node.arguments[1]);
  return res !== null && op !== null ? [`io:${res}.${op}`] : ["io:*"];
};

const extractCallRights = (node: ts.CallExpression): readonly string[] => {
  if (!ts.isPropertyAccessExpression(node.expression)) return [];
  const obj = node.expression.expression;
  const method = node.expression.name.text;
  const send = ctxSendRights(node, obj, method);
  if (send !== null) return send;
  const io = ctxIoRights(node, obj, method);
  if (io !== null) return io;
  return method === "prefetch" ? prefetchSlotsOf(node.arguments[0]) : [];
};

const selfRights = (node: ts.Node): readonly string[] => {
  if (ts.isCallExpression(node)) return extractCallRights(node);
  if (ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch") {
    return prefetchSlotsOf(node.initializer);
  }
  return [];
};

const collectRights = (sf: ts.SourceFile, node: ts.Node): readonly string[] => [
  ...selfRights(node),
  ...node.getChildren(sf).flatMap((child) => collectRights(sf, child)),
];

export function inferCellRightsCore(sourceText: string): readonly string[] {
  const sf = parseTsSource("module.ts", sourceText);
  return [...new Set(collectRights(sf, sf))].sort(cmpLex);
}
