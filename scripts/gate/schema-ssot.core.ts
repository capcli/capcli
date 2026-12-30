import ts from "typescript";
import { type SourceEntry, isExported } from "./ast-shared.core.js";
import { type GateIssue, isProductSrc, isTestPath } from "./types.core.js";

interface SsotDefinitions {
  readonly codes: Set<string>;
  readonly constants: Set<string>;
}

interface DtoEntry {
  readonly rel: string;
  readonly line: number;
  readonly name: string;
  readonly baseName: string;
  readonly props: ReadonlyMap<string, string>;
  readonly derivedFrom: ReadonlySet<string>;
}

const SSOT_DIRS: readonly string[] = ["packages/protocol/src/"];
const CODE_RE = /^E_[A-Z0-9_]{3,}$/;
const CONST_RE = /^(?:MAX_[A-Z0-9_]+|SIGNAL_PRIORITIES)$/;
const DTO_SUFFIX_RE = /(?:SqlRow|ServerEntry|Row|Result|Presentation|Dto|Entry|Input|Options|Spec|Config)$/;
const GENERIC_DTO_BASES: ReadonlySet<string> = new Set([
  "Args",
  "Config",
  "Context",
  "Entry",
  "Input",
  "Options",
  "Opts",
  "Output",
  "Params",
  "Props",
  "State",
  "Summary",
]);

function collectSsotCodeNode(node: ts.Node, out: SsotDefinitions): void {
  if (ts.isStringLiteral(node) && CODE_RE.test(node.text)) out.codes.add(node.text);
  if (ts.isNoSubstitutionTemplateLiteral(node) && CODE_RE.test(node.text)) out.codes.add(node.text);
  if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && CODE_RE.test(node.name.text)) out.codes.add(node.name.text);
  if (ts.isEnumMember(node) && ts.isIdentifier(node.name) && CODE_RE.test(node.name.text)) out.codes.add(node.name.text);
}

function collectSsotConstNode(node: ts.Node, out: SsotDefinitions): void {
  if (!ts.isVariableStatement(node) || !isExported(node)) return;
  for (const d of node.declarationList.declarations) {
    if (ts.isIdentifier(d.name) && CONST_RE.test(d.name.text)) out.constants.add(d.name.text);
  }
}

function collectSsotNode(node: ts.Node, out: SsotDefinitions): void {
  collectSsotCodeNode(node, out);
  collectSsotConstNode(node, out);
}

function collectSsotInFile(sf: ts.SourceFile, out: SsotDefinitions): void {
  const visit = (node: ts.Node): void => {
    collectSsotNode(node, out);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function collectSsotDefinitions(activeSfs: readonly SourceEntry[]): SsotDefinitions {
  const out: SsotDefinitions = { codes: new Set<string>(), constants: new Set<string>() };
  for (const { rel, sf } of activeSfs) {
    if (!isTestPath(rel) && SSOT_DIRS.some((dir) => rel.startsWith(dir))) collectSsotInFile(sf, out);
  }
  return out;
}

const GENERIC_PROPS: ReadonlySet<string> = new Set(["code", "id", "key", "kind", "message", "name", "status", "type", "value"]);

function propTypeText(sf: ts.SourceFile, member: ts.PropertySignature): string {
  return member.type === undefined ? "" : member.type.getText(sf).replace(/\s+/g, "");
}

function literalProps(sf: ts.SourceFile, members: ts.NodeArray<ts.TypeElement>): Map<string, string> {
  const props = new Map<string, string>();
  for (const m of members) {
    if (ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) props.set(m.name.text, propTypeText(sf, m));
  }
  return props;
}

interface RawDto {
  readonly rel: string;
  readonly line: number;
  readonly name: string;
  readonly sf: ts.SourceFile;
  readonly stmt: ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
}

function collectRawDtos(activeSfs: readonly SourceEntry[]): RawDto[] {
  const dtos: RawDto[] = [];
  for (const { rel, sf } of activeSfs) {
    if (!isProductSrc(rel) || rel.endsWith("/src/index.ts")) continue;
    for (const stmt of sf.statements) {
      if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      dtos.push({ rel, line, name: stmt.name.text, sf, stmt });
    }
  }
  return dtos;
}

function typeRefName(node: ts.TypeNode): string | null {
  if (!ts.isTypeReferenceNode(node)) return null;
  return ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text;
}

function mergeProps(into: Map<string, string>, from: ReadonlyMap<string, string>): void {
  for (const [k, v] of from) into.set(k, v);
}

interface ResolveCtx {
  readonly byName: ReadonlyMap<string, RawDto>;
  readonly derivedFrom: Set<string>;
  readonly seen: Set<string>;
}

function resolveState(ctx: ResolveCtx): {
  byName: ResolveCtx["byName"];
  derivedFrom: Set<string>;
  seen: Set<string>;
  props: Map<string, string>;
  merge: (from: ReadonlyMap<string, string>) => void;
} {
  const props = new Map<string, string>();
  return { ...ctx, props, merge: (from) => mergeProps(props, from) };
}

function resolveTypeProps(node: ts.TypeNode, ctx: ResolveCtx): Map<string, string> {
  const { byName, derivedFrom, seen, props, merge } = resolveState(ctx);
  if (ts.isTypeLiteralNode(node)) return literalProps(node.getSourceFile(), node.members);
  if (ts.isParenthesizedTypeNode(node)) return resolveTypeProps(node.type, ctx);
  if (ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) merge(resolveTypeProps(part, ctx));
    return props;
  }
  const ref = typeRefName(node);
  if (ref === null || !ts.isTypeReferenceNode(node)) return props;
  if ((ref === "Pick" || ref === "Omit") && node.typeArguments !== undefined && node.typeArguments.length >= 2) {
    const base = node.typeArguments[0];
    const keysNode = node.typeArguments[1];
    if (base === undefined || keysNode === undefined) return props;
    const baseProps = resolveTypeProps(base, ctx);
    const keys = new Set<string>();
    const collectKeys = (n: ts.TypeNode): void => {
      if (ts.isLiteralTypeNode(n) && ts.isStringLiteral(n.literal)) keys.add(n.literal.text);
      else if (ts.isUnionTypeNode(n)) for (const t of n.types) collectKeys(t);
    };
    collectKeys(keysNode);
    for (const [k, v] of baseProps) {
      if (ref === "Pick" ? keys.has(k) : !keys.has(k)) props.set(k, v);
    }
    return props;
  }
  derivedFrom.add(ref);
  const target = byName.get(ref);
  if (target === undefined || seen.has(ref)) return props;
  seen.add(ref);
  merge(resolveDtoProps(target, ctx));
  return props;
}

function heritageName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : "";
}

function resolveDtoProps(raw: RawDto, ctx: ResolveCtx): Map<string, string> {
  const { byName, derivedFrom, seen, props } = resolveState(ctx);
  if (ts.isInterfaceDeclaration(raw.stmt)) {
    for (const clause of raw.stmt.heritageClauses ?? []) {
      for (const heritage of clause.types) {
        const baseName = heritageName(heritage.expression);
        if ((baseName === "Pick" || baseName === "Omit") && heritage.typeArguments !== undefined) {
          const synthetic = ts.factory.createTypeReferenceNode(baseName, heritage.typeArguments);
          mergeProps(props, resolveTypeProps(synthetic, ctx));
          continue;
        }
        derivedFrom.add(baseName);
        const target = byName.get(baseName);
        if (target !== undefined && !seen.has(baseName)) {
          seen.add(baseName);
          mergeProps(props, resolveDtoProps(target, ctx));
        }
      }
    }
    mergeProps(props, literalProps(raw.sf, raw.stmt.members));
    return props;
  }
  return resolveTypeProps(raw.stmt.type, ctx);
}

function collectDtos(activeSfs: readonly SourceEntry[]): DtoEntry[] {
  const raw = collectRawDtos(activeSfs);
  const byName = new Map<string, RawDto>();
  const ambiguous = new Set<string>();
  for (const dto of raw) {
    if (byName.has(dto.name)) ambiguous.add(dto.name);
    else byName.set(dto.name, dto);
  }
  for (const name of ambiguous) byName.delete(name);
  const dtos: DtoEntry[] = [];
  for (const dto of raw) {
    const derivedFrom = new Set<string>();
    const props = resolveDtoProps(dto, { byName, derivedFrom, seen: new Set([dto.name]) });
    if (props.size < 2) continue;
    dtos.push({
      rel: dto.rel,
      line: dto.line,
      name: dto.name,
      baseName: dto.name.replace(DTO_SUFFIX_RE, ""),
      props,
      derivedFrom,
    });
  }
  return dtos;
}

function dtoOverlap(
  a: ReadonlyMap<string, string>,
  b: ReadonlyMap<string, string>,
): { inter: number; typedInter: number; jaccard: number; contain: number } {
  let inter = 0;
  let typedInter = 0;
  for (const [k, v] of a) {
    const other = b.get(k);
    if (other !== undefined) {
      inter++;
      if (other === v) typedInter++;
    }
  }
  const union = a.size + b.size - inter;
  const minSize = Math.min(a.size, b.size);
  return { inter, typedInter, jaccard: union === 0 ? 0 : inter / union, contain: minSize === 0 ? 0 : inter / minSize };
}

function reportDtoDup(a: DtoEntry, b: DtoEntry, reason: string, issues: GateIssue[]): void {
  issues.push({
    file: b.rel,
    line: b.line,
    col: 1,
    rule: "duplicate-dto",
    message: `${b.name} duplicates ${a.name} (${a.rel}:${a.line}) [${reason}]; derive via Pick/Omit or import canonical owner`,
  });
}

function isExactShapeDup(a: DtoEntry, b: DtoEntry, inter: number, typedInter: number): boolean {
  const exactShape = inter === a.props.size && inter === b.props.size && typedInter === inter;
  const distinctive = [...a.props.keys()].some((k) => !GENERIC_PROPS.has(k));
  return exactShape && inter >= 2 && distinctive && (DTO_SUFFIX_RE.test(a.name) || DTO_SUFFIX_RE.test(b.name));
}

function compareDtoPair(a: DtoEntry, b: DtoEntry, issues: GateIssue[]): boolean {
  if (a.derivedFrom.has(b.name) || b.derivedFrom.has(a.name)) return false;
  if ([...a.derivedFrom].some((name) => b.derivedFrom.has(name))) return false;
  const { inter, typedInter, jaccard, contain } = dtoOverlap(a.props, b.props);
  if (a.name === b.name || (a.baseName === b.baseName && a.baseName.length > 0 && jaccard >= 0.5 && !GENERIC_DTO_BASES.has(a.baseName))) {
    reportDtoDup(a, b, `name collision '${a.baseName}'`, issues);
    return true;
  }
  const minSize = Math.min(a.props.size, b.props.size);
  if (minSize >= 4 && typedInter >= 3 && (jaccard >= 0.7 || (inter >= 4 && contain >= 0.85))) {
    reportDtoDup(a, b, `${Math.round(Math.max(jaccard, contain) * 100)}% shape overlap`, issues);
    return true;
  }
  if (isExactShapeDup(a, b, inter, typedInter)) {
    reportDtoDup(a, b, `identical ${inter}-prop shape incl. property types`, issues);
    return true;
  }
  return false;
}

export function checkSchemaSsot(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  const dtos = collectDtos(activeSfs);
  const reported = new Set<string>();
  for (let i = 0; i < dtos.length; i++) {
    const a = dtos[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < dtos.length; j++) {
      const b = dtos[j];
      if (b === undefined) continue;
      const key = `${b.rel}:${b.line}:${b.name}`;
      if (!reported.has(key) && compareDtoPair(a, b, issues)) reported.add(key);
    }
  }
}
