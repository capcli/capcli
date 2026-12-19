import { type Diagnostic, type DiagnosticCode, type SourceSpan, createDiagnostic } from "@capcli/protocol";
import ts from "typescript";

const ALLOWED_IMPORTS = new Set(["@capcli/sdk", "@capcli/protocol", "@capcli/contracts"]);
const FORBIDDEN_GLOBALS = new Set([
  "eval",
  "Function",
  "globalThis",
  "global",
  "window",
  "self",
  "process",
  "Bun",
  "Deno",
  "Node",
  "fetch",
  "Request",
  "Response",
  "WebSocket",
  "XMLHttpRequest",
  "EventSource",
  "Reflect",
  "Proxy",
  "SharedArrayBuffer",
  "Atomics",
  "WebAssembly",
  "Buffer",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "Date",
  "performance",
  "crypto",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  "Intl",
]);
const FORBIDDEN_PROPS = new Set(["constructor", "__proto__", "prototype"]);
const FORBIDDEN_OBJ_METHODS = new Set(["setPrototypeOf", "getPrototypeOf", "defineProperty", "defineProperties"]);
const TRACKED_NAMESPACES = new Set(["Math", "Object", "Reflect"]);
const NAMESPACE_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  Math: new Set(["random"]),
  Object: FORBIDDEN_OBJ_METHODS,
  Reflect: FORBIDDEN_OBJ_METHODS,
};
const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const dirOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};
const joinPosix = (base: string, rel: string): string => {
  const out: string[] = [];
  for (const s of `${base}/${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};
const parseTs = (filePath: string, sourceText: string): ts.SourceFile =>
  ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
const spanOf = (sf: ts.SourceFile, node: ts.Node): SourceSpan => {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { file: sf.fileName, line: pos.line + 1, col: pos.character + 1 };
};
const diagAt = (sf: ts.SourceFile, node: ts.Node, code: DiagnosticCode, remedy: string): Diagnostic =>
  createDiagnostic(code, remedy, "cell", undefined, undefined, undefined, spanOf(sf, node));
const strLit = (node: ts.Expression | undefined): string | null =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node);
const hasAsyncMod = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false);
const isInTypePos = (node: ts.Node): boolean => {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
};
const isNonRefIdent = (node: ts.Identifier): boolean => {
  const p = node.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === node) ||
    (ts.isPropertyAssignment(p) && p.name === node) ||
    (ts.isBindingElement(p) && p.propertyName === node) ||
    (ts.isMethodDeclaration(p) && p.name === node) ||
    (ts.isPropertySignature(p) && p.name === node) ||
    (ts.isImportSpecifier(p) && p.propertyName === node) ||
    (ts.isExportSpecifier(p) && p.propertyName === node) ||
    isInTypePos(node)
  );
};

interface AliasEntry {
  readonly ns: string;
  readonly member: string | null;
  readonly node: ts.Node;
}

const MUTABLE_CTOR_NAMES = new Set([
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

const hasMutableContainer = (expr: ts.Expression): boolean => {
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer)) || true;
  }
  if (ts.isArrayLiteralExpression(expr)) return true;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && MUTABLE_CTOR_NAMES.has(expr.expression.text)) return true;
  if (ts.isCallExpression(expr)) {
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Object" &&
      expr.expression.name.text === "freeze" &&
      expr.arguments[0] !== undefined
    ) {
      const arg = expr.arguments[0];
      if (ts.isArrayLiteralExpression(arg)) return arg.elements.some((el) => !ts.isLiteralExpression(el));
      if (ts.isObjectLiteralExpression(arg))
        return arg.properties.some((p) => ts.isPropertyAssignment(p) && hasMutableContainer(p.initializer));
      return hasMutableContainer(arg);
    }
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Array" &&
      expr.expression.name.text === "from"
    )
      return true;
  }
  return false;
};

const collectAliasEntries = (sf: ts.SourceFile): ReadonlyMap<string, AliasEntry> => {
  const aliases = new Map<string, AliasEntry>();
  const decls: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) decls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of decls) {
      const init = node.initializer;
      if (init === undefined || !ts.isIdentifier(init)) continue;
      const targetNs =
        TRACKED_NAMESPACES.has(init.text) || FORBIDDEN_GLOBALS.has(init.text)
          ? init.text
          : aliases.get(init.text)?.member === null
            ? aliases.get(init.text)?.ns
            : undefined;
      if (targetNs === undefined) continue;
      if (ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
        aliases.set(node.name.text, { ns: targetNs, member: null, node });
        changed = true;
      } else if (ts.isObjectBindingPattern(node.name) && TRACKED_NAMESPACES.has(targetNs)) {
        const members = NAMESPACE_MEMBERS[targetNs];
        for (const el of node.name.elements) {
          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || aliases.has(el.name.text)) continue;
          const member = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (members?.has(member) === true) {
            aliases.set(el.name.text, { ns: targetNs, member, node: el });
            changed = true;
          }
        }
      }
    }
  }
  return aliases;
};

const memberBlocked = (entry: AliasEntry): boolean => entry.member !== null && (NAMESPACE_MEMBERS[entry.ns]?.has(entry.member) ?? false);

const effectiveNamespace = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): string | null => {
  if (ts.isIdentifier(expr)) {
    if (TRACKED_NAMESPACES.has(expr.text)) return expr.text;
    return aliases.get(expr.text)?.member === null ? (aliases.get(expr.text)?.ns ?? null) : null;
  }
  return null;
};

const memberOfAliasedCall = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): AliasEntry | null => {
  if (ts.isIdentifier(expr)) {
    const hit = aliases.get(expr.text);
    return hit !== undefined && hit.member !== null ? hit : null;
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    if (ns !== null) return { ns, member: expr.name.text, node: expr };
  }
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    const lit = strLit(expr.argumentExpression);
    if (ns !== null && lit !== null) return { ns, member: lit, node: expr };
  }
  return null;
};

export function checkCellAstPurityCore(filePath: string, sourceText: string, sliceCell?: string): readonly Diagnostic[] {
  const sf = parseTs(filePath, sourceText);
  const diags: Diagnostic[] = [];
  const normFile = norm(filePath);
  const isCell = !NON_CELL_RE.test(normFile);
  const cellHit = CELL_PATH_RE.exec(normFile);
  if (sliceCell !== undefined && sliceCell.length > 0 && cellHit !== null && cellHit[1] !== sliceCell) {
    diags.push(diagAt(sf, sf, "E_VERIFY_SCOPE", `slice ${sliceCell} excludes ${filePath}`));
  }
  const checkSpec = (node: ts.Node, spec: string): void => {
    if (ALLOWED_IMPORTS.has(spec)) return;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const resolved = joinPosix(dirOf(normFile), spec).replace(/\.ts$/, "");
      const targetCell = CELL_PATH_RE.exec(`${resolved}.ts`)?.[1];
      if (sliceCell !== undefined && sliceCell.length > 0 && targetCell !== undefined && targetCell !== sliceCell) {
        diags.push(diagAt(sf, node, "E_VERIFY_SCOPE", `slice ${sliceCell} cannot import cell ${targetCell}`));
      }
      if (isCell && /(?:^|\/)(?:cells|resources|scenarios)\//.test(resolved) && targetCell !== cellHit?.[1]) {
        diags.push(diagAt(sf, node, "E_VERIFY_AST", `cell cannot import ${spec}`));
      }
      return;
    }
    diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden import '${spec}'`));
  };
  for (const stmt of sf.statements) {
    if (!isCell) continue;
    if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) === 0) {
      diags.push(diagAt(sf, stmt, "E_VERIFY_AST", "mutable top-level binding forbidden in module"));
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer;
        if (init !== undefined && hasMutableContainer(init)) {
          diags.push(diagAt(sf, stmt, "E_VERIFY_AST", "mutable top-level container forbidden in module"));
        }
      }
    }
  }
  const aliases = collectAliasEntries(sf);
  for (const [name, entry] of aliases) {
    if (entry.member === null && FORBIDDEN_GLOBALS.has(entry.ns)) {
      diags.push(diagAt(sf, entry.node, "E_VERIFY_AST", `aliased forbidden global '${entry.ns}' as '${name}'`));
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) checkSpec(node, node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause === undefined && node.moduleSpecifier !== undefined)
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "wildcard export forbidden"));
      if (node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) checkSpec(node, node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) diags.push(diagAt(sf, node, "E_VERIFY_AST", "dynamic import() forbidden"));
      if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "require" || node.expression.text === "eval" || node.expression.text === "Function")
      ) {
        diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden call ${node.expression.text}()`));
      }
      if (isCell) {
        const aliased = memberOfAliasedCall(node.expression, aliases);
        if (aliased !== null && aliased.member !== null && memberBlocked(aliased)) {
          diags.push(diagAt(sf, node, "E_VERIFY_AST", `${aliased.ns}.${aliased.member} forbidden in module`));
        } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
          const ns = node.expression.expression.text;
          if (ns === "Math" && node.expression.name.text === "random")
            diags.push(diagAt(sf, node, "E_VERIFY_AST", "Math.random() forbidden in cell"));
          if ((ns === "Object" || ns === "Reflect") && FORBIDDEN_OBJ_METHODS.has(node.expression.name.text))
            diags.push(diagAt(sf, node, "E_VERIFY_AST", "Object prototype/descriptor mutation forbidden in cell"));
        } else if (ts.isElementAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
          const ns = node.expression.expression.text;
          const lit = strLit(node.expression.argumentExpression);
          if (ns === "Math" && lit === "random") diags.push(diagAt(sf, node, "E_VERIFY_AST", 'Math["random"] forbidden in cell'));
          if ((ns === "Object" || ns === "Reflect") && lit !== null && FORBIDDEN_OBJ_METHODS.has(lit))
            diags.push(diagAt(sf, node, "E_VERIFY_AST", `Object["${lit}"] prototype/descriptor mutation forbidden in cell`));
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROPS.has(node.name.text))
      diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden property .${node.name.text}`));
    if (ts.isElementAccessExpression(node)) {
      const lit = strLit(node.argumentExpression);
      if (lit !== null && FORBIDDEN_PROPS.has(lit)) diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden property ['${lit}']`));
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = ts.isIdentifier(prop.name) ? prop.name.text : ts.isStringLiteral(prop.name) ? prop.name.text : null;
        if (name === "__proto__") diags.push(diagAt(sf, prop, "E_VERIFY_AST", "__proto__ key forbidden in object literal"));
        if (
          ts.isComputedPropertyName(prop.name) &&
          (ts.isStringLiteral(prop.name.expression) || ts.isNoSubstitutionTemplateLiteral(prop.name.expression)) &&
          prop.name.expression.text === "__proto__"
        ) {
          diags.push(diagAt(sf, prop, "E_VERIFY_AST", '["__proto__"] key forbidden in object literal'));
        }
      }
    }
    if (isCell) {
      if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) === 0 && (node.flags & ts.NodeFlags.Let) === 0)
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "var forbidden in cell"));
      if (ts.isWithStatement(node)) diags.push(diagAt(sf, node, "E_VERIFY_AST", "with statement forbidden"));
      if (ts.isDebuggerStatement(node)) diags.push(diagAt(sf, node, "E_VERIFY_AST", "debugger forbidden"));
      if (ts.isDeleteExpression(node)) diags.push(diagAt(sf, node, "E_VERIFY_AST", "delete forbidden in cell"));
      if (node.kind === ts.SyntaxKind.ThisKeyword) diags.push(diagAt(sf, node, "E_VERIFY_AST", "this forbidden in cell"));
      if (ts.isAwaitExpression(node) || ts.isYieldExpression(node))
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "async/generator forbidden in cell"));
      if (isFuncLike(node) && (hasAsyncMod(node) || node.asteriskToken !== undefined))
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "async/generator function forbidden in cell"));
      if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && !isNonRefIdent(node))
        diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden global '${node.text}' in cell`));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return diags;
}
