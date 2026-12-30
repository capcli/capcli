import { DiagCode, type Diagnostic, createDiagnostic } from "@capcli/protocol";
import { dirOfPath, joinPosix, normPosix } from "@capcli/runtime";
import ts from "typescript";
import {
  ALLOWED_IMPORTS,
  type AliasEntry,
  FORBIDDEN_GLOBALS,
  FORBIDDEN_PROPS,
  collectAliasEntries,
  foldStaticString,
  memberBlocked,
  memberOfAliasedCall,
} from "./ast-alias.core.js";
import { hasAsyncMod, hasMutableContainer, isFuncLike, isNonRefIdent, spanOf } from "./ast-util.core.js";

const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)(?:\.ts|\/.*\.ts)$/;
const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;
const CONTRACTS_VIEW_RE = /(?:^|\/)contracts\/views\/[^/]+\.ts$/;

interface PurityCtx {
  readonly sf: ts.SourceFile;
  readonly normFile: string;
  readonly isCell: boolean;
  readonly cellName: string | undefined;
  readonly sliceCell: string | undefined;
  readonly aliases: ReadonlyMap<string, AliasEntry>;
  readonly sdkNamespaces: ReadonlySet<string>;
}

const purityDiag = (sf: ts.SourceFile, node: ts.Node, remedy: string, code: Diagnostic["code"] = DiagCode.E_VERIFY_AST): Diagnostic =>
  createDiagnostic({ code, remedy, culprit: "cell", span: spanOf(sf, node) });

const checkModuleSpec = (ctx: PurityCtx, node: ts.Node, spec: string): readonly Diagnostic[] => {
  if (ALLOWED_IMPORTS.includes(spec)) return [];
  if (!spec.startsWith("./") && !spec.startsWith("../")) return [purityDiag(ctx.sf, node, `forbidden import '${spec}'`)];
  const resolved = joinPosix(dirOfPath(ctx.normFile), spec).replace(/\.ts$/, "");
  const targetCell = CELL_PATH_RE.exec(`${resolved}.ts`)?.[1];
  const out: Diagnostic[] = [];
  if (ctx.sliceCell !== undefined && ctx.sliceCell.length > 0 && targetCell !== undefined && targetCell !== ctx.sliceCell) {
    out.push(purityDiag(ctx.sf, node, `slice ${ctx.sliceCell} cannot import cell ${targetCell}`, DiagCode.E_VERIFY_SCOPE));
  }
  if (ctx.isCell && /(?:^|\/)(?:cells|resources|scenarios|contracts)\//.test(resolved) && targetCell !== ctx.cellName) {
    out.push(purityDiag(ctx.sf, node, `cell cannot import ${spec}`));
  }
  return out;
};

const checkTopLevel = (ctx: PurityCtx): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  return ctx.sf.statements.flatMap((stmt) => {
    if (!ts.isVariableStatement(stmt)) return [];
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0)
      return [purityDiag(ctx.sf, stmt, "mutable top-level binding forbidden in module")];
    return stmt.declarationList.declarations.flatMap((decl) =>
      decl.initializer !== undefined && hasMutableContainer(decl.initializer)
        ? [purityDiag(ctx.sf, stmt, "mutable top-level container forbidden in module")]
        : [],
    );
  });
};

const forbiddenCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(purityDiag(ctx.sf, node, "dynamic import() forbidden"));
  if (
    ts.isIdentifier(node.expression) &&
    (node.expression.text === "require" || node.expression.text === "eval" || node.expression.text === "Function")
  ) {
    out.push(purityDiag(ctx.sf, node, `forbidden call ${node.expression.text}()`));
  }
  return out;
};

const aliasedCallDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell || !ts.isIdentifier(node.expression)) return [];
  const aliased = memberOfAliasedCall(node.expression, ctx.aliases);
  if (aliased !== null && aliased.member !== null && memberBlocked(aliased)) {
    return [purityDiag(ctx.sf, node, `${aliased.ns}.${aliased.member} forbidden in module`)];
  }
  return [];
};

const DYNAMIC_RIGHTS_METHODS: readonly string[] = Object.freeze(["map", "filter", "flatMap", "reduce"]);

const rightsBuilderDiags = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  if (!ctx.isCell || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "rights") return [];
  const arg0 = node.arguments[0];
  if (arg0 === undefined || !ts.isArrayLiteralExpression(arg0))
    return [purityDiag(ctx.sf, node, ".rights() requires static array literal")];
  const dynamic = arg0.elements.find(
    (el) =>
      ts.isSpreadElement(el) ||
      (ts.isCallExpression(el) && ts.isPropertyAccessExpression(el.expression) && DYNAMIC_RIGHTS_METHODS.includes(el.expression.name.text)),
  );
  return dynamic !== undefined ? [purityDiag(ctx.sf, dynamic, ".rights() entries must be static string literals")] : [];
};

const checkCallNode = (ctx: PurityCtx, node: ts.CallExpression): readonly Diagnostic[] => {
  const aliased = aliasedCallDiags(ctx, node);
  if (aliased.length > 0) return [...forbiddenCallDiags(ctx, node), ...aliased, ...rightsBuilderDiags(ctx, node)];
  return [...forbiddenCallDiags(ctx, node), ...rightsBuilderDiags(ctx, node)];
};

const checkProtoKey = (sf: ts.SourceFile, node: ts.ObjectLiteralExpression): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (name !== null && FORBIDDEN_PROPS.includes(name)) out.push(purityDiag(sf, prop, `${name} key forbidden in object literal`));
    if (ts.isComputedPropertyName(prop.name)) {
      const folded = foldStaticString(prop.name.expression);
      if (folded !== null && FORBIDDEN_PROPS.includes(folded))
        out.push(purityDiag(sf, prop, `["${folded}"] key forbidden in object literal`));
    }
  }
  return out;
};

const checkCellStmtSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  return [
    ...(ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) === 0 && (node.flags & ts.NodeFlags.Let) === 0
      ? [purityDiag(ctx.sf, node, "var forbidden in cell")]
      : []),
    ...(ts.isWithStatement(node) ? [purityDiag(ctx.sf, node, "with statement forbidden")] : []),
    ...(ts.isDebuggerStatement(node) ? [purityDiag(ctx.sf, node, "debugger forbidden")] : []),
    ...(ts.isDeleteExpression(node) ? [purityDiag(ctx.sf, node, "delete forbidden in cell")] : []),
  ];
};

const checkCellSyntax = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const out = [...checkCellStmtSyntax(ctx, node)];
  if (node.kind === ts.SyntaxKind.ThisKeyword) out.push(purityDiag(ctx.sf, node, "this forbidden in cell"));
  if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) out.push(purityDiag(ctx.sf, node, "async/generator forbidden in cell"));
  if (isFuncLike(node) && (hasAsyncMod(node) || node.asteriskToken !== undefined))
    out.push(purityDiag(ctx.sf, node, "async/generator function forbidden in cell"));
  if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.includes(node.text) && !isNonRefIdent(node))
    out.push(purityDiag(ctx.sf, node, `forbidden global '${node.text}' in cell`));
  return out;
};

const externalViewElementDiags = (
  ctx: PurityCtx,
  elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[],
  remedy: string,
): readonly Diagnostic[] =>
  elements.filter((el) => (el.propertyName?.text ?? el.name.text) === "externalView").map((el) => purityDiag(ctx.sf, el, remedy));

const sdkImportDiags = (ctx: PurityCtx, node: ts.Node, remedy: string): readonly Diagnostic[] | null => {
  if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "@capcli/sdk")
    return null;
  const clause = node.importClause;
  if (clause?.namedBindings === undefined || !ts.isNamedImports(clause.namedBindings)) return [];
  return externalViewElementDiags(ctx, clause.namedBindings.elements, remedy);
};

const externalViewImportDiags = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  if (CONTRACTS_VIEW_RE.test(ctx.normFile)) return [];
  const remedy = "externalView import only allowed under contracts/views/";
  const sdkDiags = sdkImportDiags(ctx, node, remedy);
  if (sdkDiags !== null) return sdkDiags;
  if (ts.isExportDeclaration(node) && node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
    return externalViewElementDiags(ctx, node.exportClause.elements, remedy);
  }
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "externalView" &&
    ts.isIdentifier(node.expression) &&
    ctx.sdkNamespaces.has(node.expression.text)
  ) {
    return [purityDiag(ctx.sf, node, remedy)];
  }
  return [];
};

const importExportDiags = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
    out.push(...checkModuleSpec(ctx, node, node.moduleSpecifier.text));
  if (ts.isExportDeclaration(node)) {
    if (node.exportClause === undefined && node.moduleSpecifier !== undefined)
      out.push(purityDiag(ctx.sf, node, "wildcard export forbidden"));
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
  if (folded !== null) return FORBIDDEN_PROPS.includes(folded) ? [purityDiag(ctx.sf, node, `forbidden property ['${folded}']`)] : [];
  if (!ctx.isCell || isNumericIndex(expr)) return [];
  return [purityDiag(ctx.sf, node, "computed member access with non-literal property forbidden in cell")];
};

const bindingDiags = (ctx: PurityCtx, node: ts.BindingElement): readonly Diagnostic[] => {
  const name = node.propertyName;
  if (name === undefined) return [];
  if (ts.isComputedPropertyName(name)) return computedKeyDiags(ctx, node, name.expression);
  return FORBIDDEN_PROPS.includes(name.text) ? [purityDiag(ctx.sf, node, `forbidden property .${name.text}`)] : [];
};

const namespaceMemberDiags = (ctx: PurityCtx, node: ts.PropertyAccessExpression | ts.ElementAccessExpression): readonly Diagnostic[] => {
  if (!ctx.isCell) return [];
  const member = memberOfAliasedCall(node, ctx.aliases);
  if (member === null || member.member === null || !memberBlocked(member)) return [];
  return [purityDiag(ctx.sf, node, `${member.ns}.${member.member} forbidden in module`)];
};

const forbiddenPropDiags = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [];
  if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROPS.includes(node.name.text))
    out.push(purityDiag(ctx.sf, node, `forbidden property .${node.name.text}`));
  if (ts.isElementAccessExpression(node)) out.push(...computedKeyDiags(ctx, node, node.argumentExpression));
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) out.push(...namespaceMemberDiags(ctx, node));
  if (ts.isBindingElement(node)) out.push(...bindingDiags(ctx, node));
  return out;
};

const checkNode = (ctx: PurityCtx, node: ts.Node): readonly Diagnostic[] => {
  const out: Diagnostic[] = [...importExportDiags(ctx, node), ...externalViewImportDiags(ctx, node)];
  if (ts.isCallExpression(node)) out.push(...checkCallNode(ctx, node));
  out.push(...forbiddenPropDiags(ctx, node));
  if (ts.isObjectLiteralExpression(node)) out.push(...checkProtoKey(ctx.sf, node));
  out.push(...checkCellSyntax(ctx, node));
  return [...out, ...node.getChildren(ctx.sf).flatMap((child) => checkNode(ctx, child))];
};

export function checkCellAstPurityCore(sf: ts.SourceFile, sliceCell?: string): readonly Diagnostic[] {
  const file_path = sf.fileName;
  const normFile = normPosix(file_path);
  const cellHit = CELL_PATH_RE.exec(normFile);
  const sdkNamespaces = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === "@capcli/sdk" &&
      stmt.importClause?.namedBindings !== undefined &&
      ts.isNamespaceImport(stmt.importClause.namedBindings)
    ) {
      sdkNamespaces.add(stmt.importClause.namedBindings.name.text);
    }
  }
  const ctx: PurityCtx = {
    sf,
    normFile,
    isCell: !NON_CELL_RE.test(normFile),
    cellName: cellHit?.[1],
    sliceCell,
    aliases: collectAliasEntries(sf),
    sdkNamespaces,
  };
  const sliceDiags =
    sliceCell !== undefined && sliceCell.length > 0 && cellHit !== null && cellHit[1] !== sliceCell
      ? [purityDiag(sf, sf, `slice ${sliceCell} excludes ${file_path}`, DiagCode.E_VERIFY_SCOPE)]
      : [];
  const aliasDiags = [...ctx.aliases.entries()]
    .filter(([, entry]) => entry.member === null && FORBIDDEN_GLOBALS.includes(entry.ns))
    .map(([name, entry]) =>
      createDiagnostic({
        code: DiagCode.E_VERIFY_AST,
        remedy: `aliased forbidden global '${entry.ns}' as '${name}'`,
        culprit: "cell",
        span: spanOf(sf, entry.node),
      }),
    );
  return [...sliceDiags, ...checkTopLevel(ctx), ...aliasDiags, ...checkNode(ctx, sf)];
}
