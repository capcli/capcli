import { cmpLex } from "@capcli/protocol";
import ts from "typescript";

const parseTs = (sourceText: string): ts.SourceFile =>
  ts.createSourceFile("module.ts", sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
const strLit = (node: ts.Expression | undefined): string | null =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
const propNameText = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;

const extractPrefetchViewSlots = (obj: ts.ObjectLiteralExpression, add: (slot: string) => void): void => {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isArrayLiteralExpression(prop.initializer)) continue;
    const slot = strLit(prop.initializer.elements[0]);
    if (slot !== null) add(slot);
  }
};

export function inferCellRightsCore(sourceText: string): readonly string[] {
  const sf = parseTs(sourceText);
  const rights = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const obj = node.expression.expression;
      const method = node.expression.name.text;
      if (ts.isIdentifier(obj) && obj.text === "ctx" && (method === "send" || method === "awaitSend")) {
        const tgt = strLit(node.arguments[0]);
        if (tgt !== null) rights.add(`emit:${tgt}`);
      }
      if (ts.isIdentifier(obj) && obj.text === "ctx" && (method === "io" || method === "awaitIo")) {
        const res = strLit(node.arguments[0]);
        const op = strLit(node.arguments[1]);
        if (res !== null && op !== null) rights.add(`io:${res}.${op}`);
      }
      if (method === "prefetch" && node.arguments[0] !== undefined && ts.isObjectLiteralExpression(node.arguments[0])) {
        extractPrefetchViewSlots(node.arguments[0], (slot) => rights.add(`view:${slot}`));
      }
    }
    if (ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch" && ts.isObjectLiteralExpression(node.initializer)) {
      extractPrefetchViewSlots(node.initializer, (slot) => rights.add(`view:${slot}`));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...rights].sort(cmpLex);
}
