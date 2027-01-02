import {
  type CellFixtureTurn,
  type CellManifest,
  DiagCode,
  type Diagnostic,
  FROZEN_LIMITS,
  type SourceSpan,
  cmpLex,
} from "@capcli/protocol";
import ts from "typescript";
import { diagCore } from "./modules.core.js";

export const ALLOWED_IMPORTS: readonly string[] = Object.freeze(["@capcli/sdk", "@capcli/protocol"]);
export const FORBIDDEN_GLOBALS: readonly string[] = Object.freeze(
  (
    "eval,Function,globalThis,global,window,self,process,Bun,Deno,Node,fetch,Request,Response,WebSocket," +
    "XMLHttpRequest,EventSource,Reflect,Proxy,SharedArrayBuffer,Atomics,WebAssembly,Buffer,setTimeout,setInterval," +
    "setImmediate,clearTimeout,clearInterval,queueMicrotask,Date,performance,crypto,require,module,exports," +
    "__dirname,__filename,Intl,console"
  ).split(","),
);
export const FORBIDDEN_PROPS: readonly string[] = Object.freeze(
  "constructor,__proto__,prototype,__defineGetter__,__defineSetter__,__lookupGetter__,__lookupSetter__".split(","),
);
const FORBIDDEN_OBJ_METHODS: readonly string[] = Object.freeze(
  "setPrototypeOf,getPrototypeOf,defineProperty,defineProperties,assign".split(","),
);
const TRACKED_NAMESPACES: readonly string[] = Object.freeze(["Math", "Object", "Reflect"]);
const NAMESPACE_MEMBERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  Math: Object.freeze(["random"]),
  Object: FORBIDDEN_OBJ_METHODS,
  Reflect: FORBIDDEN_OBJ_METHODS,
});
const foldTemplate = (expr: ts.TemplateExpression): string | null => {
  let out = expr.head.text;
  for (const span of expr.templateSpans) {
    const part = foldStaticString(span.expression);
    if (part === null) return null;
    out += part + span.literal.text;
  }
  return out;
};
const foldBinary = (expr: ts.BinaryExpression): string | null => {
  if (expr.operatorToken.kind !== ts.SyntaxKind.PlusToken) return null;
  const left = foldStaticString(expr.left);
  const right = foldStaticString(expr.right);
  return left !== null && right !== null ? left + right : null;
};
export const foldStaticString = (raw: ts.Expression): string | null => {
  const expr = ts.isParenthesizedExpression(raw) || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw) ? raw.expression : raw;
  if (expr !== raw) return foldStaticString(expr);
  if (ts.isStringLiteralLike(expr) || ts.isNumericLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) return foldTemplate(expr);
  return ts.isBinaryExpression(expr) ? foldBinary(expr) : null;
};
export interface AliasEntry {
  readonly ns: string;
  readonly member: string | null;
  readonly node: ts.Node;
}
const collectVarDecls = (sf: ts.SourceFile, node: ts.Node): readonly ts.VariableDeclaration[] => {
  const self = ts.isVariableDeclaration(node) && node.initializer !== undefined ? [node] : [];
  return [...self, ...node.getChildren(sf).flatMap((child) => collectVarDecls(sf, child))];
};
const resolveTargetNs = (initText: string, aliases: ReadonlyMap<string, AliasEntry>): string | undefined => {
  if (TRACKED_NAMESPACES.includes(initText) || FORBIDDEN_GLOBALS.includes(initText)) return initText;
  const existing = aliases.get(initText);
  return existing?.member === null ? existing.ns : undefined;
};
type AliasPair = readonly [string, AliasEntry];
const identAliasPair = (node: ts.VariableDeclaration, targetNs: string, known: ReadonlyMap<string, AliasEntry>): AliasPair | null =>
  ts.isIdentifier(node.name) && !known.has(node.name.text) ? [node.name.text, { ns: targetNs, member: null, node }] : null;
const bindingAliasPairs = (
  node: ts.VariableDeclaration,
  targetNs: string,
  known: ReadonlyMap<string, AliasEntry>,
): readonly AliasPair[] => {
  if (!ts.isObjectBindingPattern(node.name) || !TRACKED_NAMESPACES.includes(targetNs)) return [];
  const members = NAMESPACE_MEMBERS[targetNs] ?? [];
  const out: AliasPair[] = [];
  for (const el of node.name.elements) {
    if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name) || known.has(el.name.text)) continue;
    const elName = el.name.text;
    if (out.some(([name]) => name === elName)) continue;
    const member = el.propertyName !== undefined && ts.isIdentifier(el.propertyName) ? el.propertyName.text : elName;
    if (members.includes(member)) out.push([elName, { ns: targetNs, member, node: el }]);
  }
  return out;
};
const aliasPairsFor = (node: ts.VariableDeclaration, targetNs: string, known: ReadonlyMap<string, AliasEntry>): readonly AliasPair[] => {
  const ident = identAliasPair(node, targetNs, known);
  return ident !== null ? [ident] : bindingAliasPairs(node, targetNs, known);
};
const collectAliasPass = (decls: readonly ts.VariableDeclaration[], aliases: ReadonlyMap<string, AliasEntry>): readonly AliasPair[] => {
  const working = new Map(aliases);
  const added: AliasPair[] = [];
  for (const node of decls) {
    if (node.initializer === undefined || !ts.isIdentifier(node.initializer)) continue;
    const targetNs = resolveTargetNs(node.initializer.text, working);
    if (targetNs === undefined) continue;
    for (const pair of aliasPairsFor(node, targetNs, working)) {
      working.set(pair[0], pair[1]);
      added.push(pair);
    }
  }
  return added;
};
export const collectAliasEntries = (sf: ts.SourceFile): ReadonlyMap<string, AliasEntry> => {
  const decls = collectVarDecls(sf, sf);
  const aliases = new Map<string, AliasEntry>();
  for (let added = collectAliasPass(decls, aliases); added.length > 0; added = collectAliasPass(decls, aliases)) {
    for (const [name, entry] of added) aliases.set(name, entry);
  }
  return aliases;
};
export const memberBlocked = (entry: AliasEntry): boolean =>
  entry.member !== null && (NAMESPACE_MEMBERS[entry.ns]?.includes(entry.member) ?? false);
const effectiveNamespace = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): string | null => {
  if (!ts.isIdentifier(expr)) return null;
  if (TRACKED_NAMESPACES.includes(expr.text)) return expr.text;
  const hit = aliases.get(expr.text);
  return hit?.member === null ? hit.ns : null;
};
export const memberOfAliasedCall = (expr: ts.Expression, aliases: ReadonlyMap<string, AliasEntry>): AliasEntry | null => {
  if (ts.isIdentifier(expr)) {
    const hit = aliases.get(expr.text);
    return hit !== undefined && hit.member !== null ? hit : null;
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    return ns !== null ? { ns, member: expr.name.text, node: expr } : null;
  }
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const ns = effectiveNamespace(expr.expression, aliases);
    const lit = foldStaticString(expr.argumentExpression);
    return ns !== null && lit !== null ? { ns, member: lit, node: expr } : null;
  }
  return null;
};

export const parseTsSource = (file_path: string, sourceText: string): ts.SourceFile =>
  ts.createSourceFile(file_path, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

const strLit = (node: ts.Expression | undefined): string | null =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

export const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);

const MUTABLE_CTOR_NAMES: readonly string[] = Object.freeze(
  "Map,Set,WeakMap,WeakSet,Array,Uint8Array,Int8Array,Int16Array,Int32Array,Float32Array,Float64Array".split(","),
);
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
const unwrapExprCore = (expr: ts.Expression): ts.Expression =>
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

const BRANCH_KINDS: readonly ts.SyntaxKind[] = Object.freeze([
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
const BRANCH_OPS: readonly ts.SyntaxKind[] = Object.freeze([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const countBranches = (sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration, node: ts.Node): number => {
  if (node !== fn && isFuncLike(node)) return 0;
  const self =
    (BRANCH_KINDS.includes(node.kind) ? 1 : 0) + (ts.isBinaryExpression(node) && BRANCH_OPS.includes(node.operatorToken.kind) ? 1 : 0);
  return node.getChildren(sf).reduce((sum, child) => sum + countBranches(sf, fn, child), self);
};

const collectComplexities = (sf: ts.SourceFile, node: ts.Node): readonly number[] => {
  const self = isFuncLike(node) && node.body !== undefined ? [1 + countBranches(sf, node, node)] : [];
  return [...self, ...node.getChildren(sf).flatMap((child) => collectComplexities(sf, child))];
};

export function computeModuleComplexitiesCore(sf: ts.SourceFile): readonly number[] {
  return collectComplexities(sf, sf);
}

const ceilingDiag = (cellId: string, measured: number, ceiling: number, label: string): readonly Diagnostic[] =>
  measured > ceiling
    ? [diagCore(DiagCode.E_VERIFY_AST, `cell ${cellId} ${label} ${measured} exceeds ${ceiling}`, { measured, ceiling })]
    : [];

const duplicateFixtureDiags = (cellId: string, fixtures: readonly CellFixtureTurn[]): readonly Diagnostic[] => {
  const seen = new Set<string>();
  const diags: Diagnostic[] = [];
  for (const f of fixtures) {
    if (seen.has(f.name)) diags.push(diagCore(DiagCode.E_VERIFY_AST, `cell ${cellId} duplicate fixture ${f.name}`));
    seen.add(f.name);
  }
  return diags;
};

export function enforceVerifyCeilingsCore(
  manifest: CellManifest,
  fixtures: readonly CellFixtureTurn[],
  complexities: readonly number[],
  workerBundleBytes: number,
  maxIndexes: number,
): readonly Diagnostic[] {
  const summaryBad =
    manifest.summary !== undefined && (manifest.summary.length === 0 || manifest.summary.length > FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS);
  return [
    ...ceilingDiag(manifest.id, Object.keys(manifest.messages).length, FROZEN_LIMITS.MAX_CELL_MESSAGES, "messages"),
    ...ceilingDiag(manifest.id, manifest.required_rights.length, FROZEN_LIMITS.MAX_CELL_RIGHTS, "rights"),
    ...ceilingDiag(manifest.id, manifest.indexes.length, maxIndexes, "indexes"),
    ...ceilingDiag(manifest.id, workerBundleBytes, FROZEN_LIMITS.MAX_WORKER_BUNDLE_BYTES, "worker bytes"),
    ...complexities.flatMap((c, i) => ceilingDiag(manifest.id, c, FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY, `fn[${i}] complexity`)),
    ...(manifest.doc.trim().length === 0 ? [diagCore(DiagCode.E_VERIFY_AST, `cell ${manifest.id} missing doc()`)] : []),
    ...(summaryBad
      ? [
          diagCore(DiagCode.E_VERIFY_AST, `cell ${manifest.id} summary length invalid`, {
            measured: manifest.summary?.length,
            ceiling: FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS,
          }),
        ]
      : []),
    ...(fixtures.length === 0 && !manifest.retired
      ? [diagCore(DiagCode.E_VERIFY_AST, `cell ${manifest.id} requires at least one fixture`, { measured: 0, ceiling: 1 })]
      : []),
    ...duplicateFixtureDiags(manifest.id, fixtures),
  ];
}

export function enforceLibCeilingsCore(lib_file_locs: readonly number[], label = "lib"): readonly Diagnostic[] {
  const total = lib_file_locs.reduce((sum, n) => sum + n, 0);
  return [
    ...lib_file_locs.flatMap((loc, i) =>
      loc > FROZEN_LIMITS.MAX_LIB_FILE_LOC
        ? [
            diagCore(DiagCode.E_VERIFY_AST, `${label} file[${i}] ${loc} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_FILE_LOC}`, {
              measured: loc,
              ceiling: FROZEN_LIMITS.MAX_LIB_FILE_LOC,
            }),
          ]
        : [],
    ),
    ...(total > FROZEN_LIMITS.MAX_LIB_TOTAL_LOC
      ? [
          diagCore(DiagCode.E_VERIFY_AST, `${label} total ${total} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_TOTAL_LOC}`, {
            measured: total,
            ceiling: FROZEN_LIMITS.MAX_LIB_TOTAL_LOC,
          }),
        ]
      : []),
  ];
}

export function enforceModuleLibCeilingsCore(module_lib_file_locs: Readonly<Record<string, readonly number[]>>): readonly Diagnostic[] {
  return Object.keys(module_lib_file_locs)
    .sort()
    .flatMap((moduleId) => enforceLibCeilingsCore(module_lib_file_locs[moduleId] ?? [], `module ${moduleId} lib`));
}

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
