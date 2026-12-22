import type { Diagnostic } from "@capcli/protocol";
import ts from "typescript";
import {
  ALLOWED_IMPORTS,
  type AliasEntry,
  FORBIDDEN_GLOBALS,
  FORBIDDEN_OBJ_METHODS,
  FORBIDDEN_PROPS,
  astDiagAt,
  collectAliasEntries,
  diagAt,
  foldStaticString,
  hasAsyncMod,
  hasMutableContainer,
  isNonRefIdent,
  memberBlocked,
  memberOfAliasedCall,
} from "./ast-alias.core.js";
import { dirOfPath, isFuncLike, joinPosix, normPath, parseTsSource } from "./ast-util.core.js";

const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)(?:\.ts|\/.*\.ts)$/;
const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;

interface PurityCtx {
  readonly sf: ts.SourceFile;
  readonly normFile: string;
  readonly isCell: boolean;
  readonly cellName: string | undefined;
  readonly sliceCell: string | undefined;
  readonly aliases: ReadonlyMap<string, AliasEntry>;
}

const checkModuleSpec = (ctx: PurityCtx, node: ts.Node, spec: string): readonly Diagnostic[] => {
  if (ALLOWED_IMPORTS.includes(spec)) return [];
  if (!spec.startsWith("./") && !spec.startsWith("../")) return [astDiagAt(ctx.sf, node, `forbidden import '${spec}'`)];
  const resolved = joinPosix(dirOfPath(ctx.normFile), spec).replace(/\.ts$/, "");
  const targetCell = CELL_PATH_RE.exec(`${resolved}.ts`)?.[1];
  const out: Diagnostic[] = [];
  if (ctx.sliceCell !== undefined && ctx.sliceCell.length > 0 && targetCell !== undefined && targetCell !== ctx.sliceCell) {
    out.push(diagAt(ctx.sf, node, "E_VERIFY_SCOPE", `slice ${ctx.sliceCell} cannot import cell ${targetCell}`));
  }
  if (ctx.isCell && /(?:^|\/)(?:cells|resources|scenarios)\//.test(resolved) && targetCell !== ctx.cellName) {
    out.push(astDiagAt(ctx.sf, node, `cell cannot import ${spec}`));
  }
  return out;
};

const checkTopLevel = (ctx: PurityCtx): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out: Diagnostic[] = [];
  for (const stmt of ctx.sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) {
      out.push(astDiagAt(ctx.sf, stmt, "mutable top-level binding forbidden in module"));
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer !== undefined && hasMutableContainer(decl.initializer))
        out.push(astDiagAt(ctx.sf, stmt, "mutable top-level container forbidden in module"));
    }
  }
  return out;
};

const forbiddenCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(astDiagAt(ctx.sf, node, "dynamic import() forbidden"));
  if (
    ts.isIdentifier(node.expression) &&
    (node.expression.text === "require" || node.expression.text === "eval" || node.expression.text === "Function")
  ) {
    out.push(astDiagAt(ctx.sf, node, `forbidden call ${node.expression.text}()`));
  }
  return out;
};

const aliasedCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const aliased = memberOfAliasedCall(node.expression, ctx.aliases);
  if (aliased !== null && aliased.member !== null && memberBlocked(aliased)) {
    return [astDiagAt(ctx.sf, node, `${aliased.ns}.${aliased.member} forbidden in module`)];
  }
  return [];
};

const propNsCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell || !ts.isPropertyAccessExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return [];
  const ns = node.expression.expression.text;
  const out: Diagnostic[] = [];
  if (ns === "Math" && node.expression.name.text === "random") out.push(astDiagAt(ctx.sf, node, "Math.random() forbidden in cell"));
  if ((ns === "Object" || ns === "Reflect") && FORBIDDEN_OBJ_METHODS.includes(node.expression.name.text))
    out.push(astDiagAt(ctx.sf, node, "Object prototype/descriptor mutation forbidden in cell"));
  return out;
};

const elementNsCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell || !ts.isElementAccessExpression(node.expression) || !ts.isIdentifier(node.expression.expression)) return [];
  const ns = node.expression.expression.text;
  const lit = foldStaticString(node.expression.argumentExpression);
  const out: Diagnostic[] = [];
  if (ns === "Math" && lit === "random") out.push(astDiagAt(ctx.sf, node, 'Math["random"] forbidden in cell'));
  if ((ns === "Object" || ns === "Reflect") && lit !== null && FORBIDDEN_OBJ_METHODS.includes(lit))
    out.push(astDiagAt(ctx.sf, node, `Object["${lit}"] prototype/descriptor mutation forbidden in cell`));
  return out;
};

const DYNAMIC_RIGHTS_METHODS: readonly string[] = Object.freeze(["map", "filter", "flatMap", "reduce"]);

const rightsBuilderDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "rights") return [];
  const arg0 = node.arguments[0];
  if (arg0 === undefined || !ts.isArrayLiteralExpression(arg0)) return [astDiagAt(ctx.sf, node, ".rights() requires static array literal")];
  const dynamic = arg0.elements.find(
    (el) =>
      ts.isSpreadElement(el) ||
      (ts.isCallExpression(el) && ts.isPropertyAccessExpression(el.expression) && DYNAMIC_RIGHTS_METHODS.includes(el.expression.name.text)),
  );
  return dynamic !== undefined ? [astDiagAt(ctx.sf, dynamic, ".rights() entries must be static string literals")] : [];
};

const checkCallNode = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  const aliased = aliasedCallDiags(ctx, node);
  if (aliased.length > 0) return [...forbiddenCallDiags(ctx, node), ...aliased, ...rightsBuilderDiags(ctx, node)];
  return [
    ...forbiddenCallDiags(ctx, node),
    ...propNsCallDiags(ctx, node),
    ...elementNsCallDiags(ctx, node),
    ...rightsBuilderDiags(ctx, node),
  ];
};

const checkProtoKey = (sf: ts.SourceFile, node: ts.ObjectLiteralExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (name === "__proto__") out.push(astDiagAt(sf, prop, "__proto__ key forbidden in object literal"));
    if (ts.isComputedPropertyName(prop.name)) {
      const folded = foldStaticString(prop.name.expression);
      if (folded !== null && FORBIDDEN_PROPS.includes(folded))
        out.push(astDiagAt(sf, prop, `["${folded}"] key forbidden in object literal`));
    }
  }
  return out;
};

const checkCellStmtSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out: Diagnostic[] = [];
  if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) === 0 && (node.flags & ts.NodeFlags.Let) === 0)
    out.push(astDiagAt(ctx.sf, node, "var forbidden in cell"));
  if (ts.isWithStatement(node)) out.push(astDiagAt(ctx.sf, node, "with statement forbidden"));
  if (ts.isDebuggerStatement(node)) out.push(astDiagAt(ctx.sf, node, "debugger forbidden"));
  if (ts.isDeleteExpression(node)) out.push(astDiagAt(ctx.sf, node, "delete forbidden in cell"));
  return out;
};

const checkCellSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out = [...checkCellStmtSyntax(ctx, node)];
  if (node.kind === ts.SyntaxKind.ThisKeyword) out.push(astDiagAt(ctx.sf, node, "this forbidden in cell"));
  if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) out.push(astDiagAt(ctx.sf, node, "async/generator forbidden in cell"));
  if (isFuncLike(node) && (hasAsyncMod(node) || node.asteriskToken !== undefined))
    out.push(astDiagAt(ctx.sf, node, "async/generator function forbidden in cell"));
  if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.includes(node.text) && !isNonRefIdent(node))
    out.push(astDiagAt(ctx.sf, node, `forbidden global '${node.text}' in cell`));
  return out;
};

const importExportDiags = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
    out.push(...checkModuleSpec(ctx, node, node.moduleSpecifier.text));
  if (ts.isExportDeclaration(node)) {
    if (node.exportClause === undefined && node.moduleSpecifier !== undefined)
      out.push(astDiagAt(ctx.sf, node, "wildcard export forbidden"));
    if (node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier))
      out.push(...checkModuleSpec(ctx, node, node.moduleSpecifier.text));
  }
  return out;
};

const isNumericIndex = (expr: ts.Expression): boolean =>
  ts.isNumericLiteral(expr) ||
  (ts.isPrefixUnaryExpression(expr) &&
    (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(expr.operand));

const computedKeyDiags = (ctx: PurityCtx, node: ts.Node, expr: ts.Expression): readonly Diagnostic[] => {
  const folded = foldStaticString(expr);
  if (folded !== null) return FORBIDDEN_PROPS.includes(folded) ? [astDiagAt(ctx.sf, node, `forbidden property ['${folded}']`)] : [];
  if (!ctx.isCell || isNumericIndex(expr)) return [];
  return [astDiagAt(ctx.sf, node, "computed member access with non-literal property forbidden in cell")];
};

const bindingDiags = (ctx: PurityCtx, node: ts.BindingElement): readonly Diagnostic[] => {
  const name = node.propertyName;
  if (name === undefined) return [];
  if (ts.isComputedPropertyName(name)) return computedKeyDiags(ctx, node, name.expression);
  return FORBIDDEN_PROPS.includes(name.text) ? [astDiagAt(ctx.sf, node, `forbidden property .${name.text}`)] : [];
};

const forbiddenPropDiags = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROPS.includes(node.name.text))
    out.push(astDiagAt(ctx.sf, node, `forbidden property .${node.name.text}`));
  if (ts.isElementAccessExpression(node)) out.push(...computedKeyDiags(ctx, node, node.argumentExpression));
  if (ts.isBindingElement(node)) out.push(...bindingDiags(ctx, node));
  return out;
};

const checkNode = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [...importExportDiags(ctx, node)];
  if (ts.isCallExpression(node)) out.push(...checkCallNode(ctx, node));
  out.push(...forbiddenPropDiags(ctx, node));
  if (ts.isObjectLiteralExpression(node)) out.push(...checkProtoKey(ctx.sf, node));
  out.push(...checkCellSyntax(ctx, node));
  return [...out, ...node.getChildren(ctx.sf).flatMap((child) => checkNode(ctx, child))];
};

export function checkCellAstPurityCore(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
  const sf = parseTsSource(filePath, sourceText);
  const normFile = normPath(filePath);
  const cellHit = CELL_PATH_RE.exec(normFile);
  const ctx: PurityCtx = {
    sf,
    normFile,
    isCell: !NON_CELL_RE.test(normFile),
    cellName: cellHit?.[1],
    sliceCell,
    aliases: collectAliasEntries(sf),
  };
  const sliceDiags =
    sliceCell !== undefined && sliceCell.length > 0 && cellHit !== null && cellHit[1] !== sliceCell
      ? [diagAt(sf, sf, "E_VERIFY_SCOPE", `slice ${sliceCell} excludes ${filePath}`)]
      : [];
  const aliasDiags = [...ctx.aliases.entries()]
    .filter(([, entry]) => entry.member === null && FORBIDDEN_GLOBALS.includes(entry.ns))
    .map(([name, entry]) => astDiagAt(sf, entry.node, `aliased forbidden global '${entry.ns}' as '${name}'`));
  return [...sliceDiags, ...checkTopLevel(ctx), ...aliasDiags, ...checkNode(ctx, sf)];
}
