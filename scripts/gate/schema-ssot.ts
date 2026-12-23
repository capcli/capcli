import ts from "typescript";
import { type GateIssue, isProductSrc, isTestPath } from "./types.js";

interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

interface SsotDefinitions {
  readonly codes: Set<string>;
  readonly constants: Set<string>;
}

interface DtoEntry {
  readonly rel: string;
  readonly line: number;
  readonly name: string;
  readonly baseName: string;
  readonly props: ReadonlySet<string>;
}

const SSOT_DIRS: readonly string[] = ["packages/protocol/src/", "packages/contracts/src/"];
const CODE_RE = /^E_[A-Z0-9_]{3,}$/;
const CONST_RE = /^(?:MAX_[A-Z0-9_]+|SIGNAL_PRIORITIES)$/;
const DTO_SUFFIX_RE = /(?:SqlRow|Row|Result|Presentation|Dto)$/;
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

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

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

function extractProps(members: ts.NodeArray<ts.TypeElement>): Set<string> {
  const props = new Set<string>();
  for (const m of members) {
    if (ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) props.add(m.name.text);
  }
  return props;
}

function collectDtos(activeSfs: readonly SourceEntry[]): DtoEntry[] {
  const dtos: DtoEntry[] = [];
  for (const { rel, sf } of activeSfs) {
    if (!isProductSrc(rel) || rel.endsWith("/src/index.ts")) continue;
    for (const stmt of sf.statements) {
      if (!isExported(stmt)) continue;
      if (ts.isInterfaceDeclaration(stmt)) {
        const props = extractProps(stmt.members);
        if (props.size < 2) continue;
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        dtos.push({ rel, line, name: stmt.name.text, baseName: stmt.name.text.replace(DTO_SUFFIX_RE, ""), props });
        continue;
      }
      if (ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
        const props = extractProps(stmt.type.members);
        if (props.size < 2) continue;
        const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
        dtos.push({ rel, line, name: stmt.name.text, baseName: stmt.name.text.replace(DTO_SUFFIX_RE, ""), props });
      }
    }
  }
  return dtos;
}

function dtoOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { inter: number; jaccard: number; contain: number } {
  let inter = 0;
  for (const k of a) if (b.has(k)) inter++;
  const union = a.size + b.size - inter;
  const minSize = Math.min(a.size, b.size);
  return { inter, jaccard: union === 0 ? 0 : inter / union, contain: minSize === 0 ? 0 : inter / minSize };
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

function compareDtoPair(a: DtoEntry, b: DtoEntry, issues: GateIssue[]): void {
  const { inter, jaccard, contain } = dtoOverlap(a.props, b.props);
  if (a.baseName === b.baseName && (!GENERIC_DTO_BASES.has(a.baseName) || jaccard >= 0.5)) {
    reportDtoDup(a, b, `name collision '${a.baseName}'`, issues);
    return;
  }
  if (Math.min(a.props.size, b.props.size) >= 4 && (jaccard >= 0.7 || (inter >= 4 && contain >= 0.85))) {
    reportDtoDup(a, b, `${Math.round(Math.max(jaccard, contain) * 100)}% shape overlap`, issues);
  }
}

export function checkSchemaSsot(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  const dtos = collectDtos(activeSfs);
  for (let i = 0; i < dtos.length; i++) {
    const a = dtos[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < dtos.length; j++) {
      const b = dtos[j];
      if (b !== undefined && a.rel !== b.rel) compareDtoPair(a, b, issues);
    }
  }
}
