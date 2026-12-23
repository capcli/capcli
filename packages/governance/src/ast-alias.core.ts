import ts from "typescript";

export const ALLOWED_IMPORTS: readonly string[] = Object.freeze(["@capcli/sdk", "@capcli/protocol", "@capcli/contracts"]);
export const FORBIDDEN_GLOBALS: readonly string[] = Object.freeze(
  (
    "eval,Function,globalThis,global,window,self,process,Bun,Deno,Node,fetch,Request,Response,WebSocket," +
    "XMLHttpRequest,EventSource,Reflect,Proxy,SharedArrayBuffer,Atomics,WebAssembly,Buffer,setTimeout,setInterval," +
    "setImmediate,clearTimeout,clearInterval,queueMicrotask,Date,performance,crypto,require,module,exports," +
    "__dirname,__filename,Intl,console"
  ).split(","),
);
export const FORBIDDEN_PROPS: readonly string[] = Object.freeze([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);
const FORBIDDEN_OBJ_METHODS: readonly string[] = Object.freeze([
  "setPrototypeOf",
  "getPrototypeOf",
  "defineProperty",
  "defineProperties",
  "assign",
]);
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
