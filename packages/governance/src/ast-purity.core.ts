import {
  type CellFixtureTurn,
  type CellManifest,
  type Diagnostic,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type SourceSpan,
  createDiagnostic,
} from "@capcli/protocol";
import ts from "typescript";
import { cmpStr } from "./contracts.core";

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
const CELL_PATH_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
const NON_CELL_RE = /(?:^|\/)(?:resources|scenarios)\/[^/]+\.ts$/;
const PKG_ENTRY_MAP: Readonly<Record<string, readonly string[]>> = {
  "@capcli/sdk": [
    ".capcli/worktree/sdk/index.d.ts",
    ".capcli/worktree/sdk/index.ts",
    "node_modules/@capcli/sdk/dist/index.d.ts",
    "node_modules/@capcli/sdk/src/index.ts",
  ],
  "@capcli/protocol": [
    ".capcli/worktree/protocol/index.d.ts",
    "node_modules/@capcli/protocol/dist/index.d.ts",
    "node_modules/@capcli/protocol/src/index.ts",
  ],
  "@capcli/contracts": [
    ".capcli/worktree/contracts.d.ts",
    "node_modules/@capcli/contracts/dist/index.d.ts",
    "node_modules/@capcli/contracts/src/index.ts",
  ],
};
const BRANCH_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CatchClause,
]);
const BRANCH_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const dirOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};
const baseOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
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
const propNameText = (name: ts.PropertyName): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;
const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node);
const isCallMethod = (node: ts.CallExpression, obj: string, methods: ReadonlySet<string>): boolean =>
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === obj &&
  methods.has(node.expression.name.text);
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

const collectHandlerNodes = (sf: ts.SourceFile): readonly ts.Node[] => {
  const out: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    const obj = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      obj !== undefined &&
      ts.isObjectLiteralExpression(obj)
    ) {
      const method = node.expression.name.text;
      if (method === "handlers" || method === "subscribes") {
        for (const prop of obj.properties) {
          if (method === "handlers") {
            if (ts.isPropertyAssignment(prop) && isFuncLike(prop.initializer)) out.push(prop.initializer);
            else if (ts.isMethodDeclaration(prop)) out.push(prop);
          } else if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
            const h = prop.initializer.properties.find(
              (p) => (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && propNameText(p.name) === "handle",
            );
            if (h !== undefined && ts.isPropertyAssignment(h) && isFuncLike(h.initializer)) out.push(h.initializer);
            else if (h !== undefined && ts.isMethodDeclaration(h)) out.push(h);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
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
    if (isCell && ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) === 0) {
      diags.push(diagAt(sf, stmt, "E_VERIFY_AST", "mutable top-level binding forbidden in cell"));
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
      if (isCell && isCallMethod(node, "Math", new Set(["random"])))
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "Math.random() forbidden in cell"));
      if (isCell && isCallMethod(node, "Object", FORBIDDEN_OBJ_METHODS))
        diags.push(diagAt(sf, node, "E_VERIFY_AST", "Object prototype/descriptor mutation forbidden in cell"));
    }
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROPS.has(node.name.text))
      diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden property .${node.name.text}`));
    if (ts.isElementAccessExpression(node)) {
      const lit = strLit(node.argumentExpression);
      if (lit !== null && FORBIDDEN_PROPS.has(lit)) diags.push(diagAt(sf, node, "E_VERIFY_AST", `forbidden property ['${lit}']`));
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

export function computeHandlerComplexitiesCore(sourceText: string): readonly number[] {
  const sf = parseTs("cell.ts", sourceText);
  return collectHandlerNodes(sf).map((handler) => {
    let score = 1;
    const count = (node: ts.Node): void => {
      if (BRANCH_KINDS.has(node.kind)) score += 1;
      if (ts.isBinaryExpression(node) && BRANCH_OPS.has(node.operatorToken.kind)) score += 1;
      ts.forEachChild(node, count);
    };
    count(handler);
    return score;
  });
}

export function inferCellRightsCore(sourceText: string): readonly string[] {
  const sf = parseTs("cell.ts", sourceText);
  const rights = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (isCallMethod(node, "ctx", new Set(["send", "awaitSend"]))) {
        const tgt = strLit(node.arguments[0]);
        if (tgt !== null) rights.add(`emit:${tgt}`);
      }
      if (isCallMethod(node, "ctx", new Set(["io", "awaitIo"]))) {
        const res = strLit(node.arguments[0]);
        const op = strLit(node.arguments[1]);
        if (res !== null && op !== null) rights.add(`io:${res}.${op}`);
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "prefetch" &&
        node.arguments[0] !== undefined &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        for (const prop of node.arguments[0].properties)
          if (ts.isPropertyAssignment(prop) && ts.isArrayLiteralExpression(prop.initializer)) {
            const v = strLit(prop.initializer.elements[0]);
            if (v !== null) rights.add(`view:${v}`);
          }
      }
    }
    if (ts.isPropertyAssignment(node) && propNameText(node.name) === "prefetch" && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties)
        if (ts.isPropertyAssignment(prop) && ts.isArrayLiteralExpression(prop.initializer)) {
          const v = strLit(prop.initializer.elements[0]);
          if (v !== null) rights.add(`view:${v}`);
        }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...rights].sort(cmpStr);
}

export function enforceVerifyCeilingsCore(
  manifest: CellManifest,
  fixtures: readonly CellFixtureTurn[],
  handlerComplexities: readonly number[],
  workerBundleBytes: number,
  maxIndexes: number,
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const msgCount = Object.keys(manifest.messages).length;
  const check = (measured: number, ceiling: number, label: string): void => {
    if (measured > ceiling)
      diags.push(
        createDiagnostic("E_VERIFY_AST", `cell ${manifest.id} ${label} ${measured} exceeds ${ceiling}`, "cell", measured, ceiling),
      );
  };
  check(msgCount, FROZEN_LIMITS.MAX_CELL_MESSAGES, "messages");
  check(manifest.required_rights.length, FROZEN_LIMITS.MAX_CELL_RIGHTS, "rights");
  check(manifest.indexes.length, maxIndexes, "indexes");
  check(workerBundleBytes, FROZEN_LIMITS.MAX_WORKER_BUNDLE_BYTES, "worker bytes");
  handlerComplexities.forEach((c, i) => check(c, FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY, `handler[${i}] complexity`));
  if (manifest.doc.trim().length === 0) diags.push(createDiagnostic("E_VERIFY_AST", `cell ${manifest.id} missing doc()`, "cell"));
  if (manifest.summary !== undefined && (manifest.summary.length === 0 || manifest.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)) {
    diags.push(
      createDiagnostic(
        "E_VERIFY_AST",
        `cell ${manifest.id} summary length invalid`,
        "cell",
        manifest.summary.length,
        FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS,
      ),
    );
  }
  if (fixtures.length === 0)
    diags.push(createDiagnostic("E_VERIFY_AST", `cell ${manifest.id} requires at least one fixture`, "cell", 0, 1));
  const seen = new Set<string>();
  for (const f of fixtures) {
    if (seen.has(f.name)) diags.push(createDiagnostic("E_VERIFY_AST", `cell ${manifest.id} duplicate fixture ${f.name}`, "cell"));
    seen.add(f.name);
  }
  return diags;
}

export function enforceLibCeilingsCore(libFileLocs: readonly number[]): readonly Diagnostic[] {
  const total = libFileLocs.reduce((sum, n) => sum + n, 0);
  return [
    ...libFileLocs.flatMap((loc, i) =>
      loc > FROZEN_LIMITS.MAX_LIB_FILE_LOC
        ? [
            createDiagnostic(
              "E_VERIFY_AST",
              `lib file[${i}] ${loc} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_FILE_LOC}`,
              "cell",
              loc,
              FROZEN_LIMITS.MAX_LIB_FILE_LOC,
            ),
          ]
        : [],
    ),
    ...(total > FROZEN_LIMITS.MAX_LIB_TOTAL_LOC
      ? [
          createDiagnostic(
            "E_VERIFY_AST",
            `lib total ${total} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_TOTAL_LOC}`,
            "cell",
            total,
            FROZEN_LIMITS.MAX_LIB_TOTAL_LOC,
          ),
        ]
      : []),
  ];
}

export function runTypecheckFilesCore(
  stagedFiles: Readonly<Record<string, string>>,
  tsLibFiles: Readonly<Record<string, string>>,
  _tsTargetVersion: string,
): readonly Diagnostic[] {
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(stagedFiles)) files.set(norm(k), v);
  for (const [k, v] of Object.entries(tsLibFiles)) {
    const n = norm(k);
    files.set(n, v);
    files.set(baseOf(n), v);
  }
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noImplicitAny: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const resolveLocal = (base: string, spec: string): string | undefined => {
    const stem = joinPosix(base, spec);
    return [stem, `${stem}.ts`, `${stem}.d.ts`, `${stem}/index.ts`, `${stem}/index.d.ts`].find((c) => files.has(c));
  };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, lang) => {
      const txt = files.get(norm(fileName));
      return txt === undefined ? undefined : ts.createSourceFile(fileName, txt, lang, true);
    },
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    fileExists: (fileName) => files.has(norm(fileName)),
    readFile: (fileName) => files.get(norm(fileName)),
    getCanonicalFileName: (fileName) => norm(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: (opts) => ts.getDefaultLibFileName(opts),
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        const pkgHit = PKG_ENTRY_MAP[name]?.find((c) => files.has(c));
        const hit =
          pkgHit ?? (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOf(norm(containingFile)), name) : undefined);
        return hit === undefined
          ? undefined
          : {
              resolvedFileName: hit,
              isExternalLibraryImport: false,
              extension: hit.endsWith(".d.ts") ? ts.Extension.Dts : ts.Extension.Ts,
            };
      }),
  };
  const roots = Object.keys(stagedFiles)
    .map(norm)
    .filter((f) => f.endsWith(".ts") || f.endsWith(".d.ts"));
  const program = ts.createProgram(roots, options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const span =
      d.file !== undefined && d.start !== undefined
        ? (() => {
            const pos = d.file.getLineAndCharacterOfPosition(d.start);
            return { file: d.file.fileName, line: pos.line + 1, col: pos.character + 1 };
          })()
        : undefined;
    return createDiagnostic("E_VERIFY_COMPILE", msg, "cell", undefined, undefined, undefined, span);
  });
}
