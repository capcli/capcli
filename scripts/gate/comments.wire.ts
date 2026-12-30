import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import ts from "typescript";
import { parseJsonObject } from "./scaffolds.wire.js";
import { CODE_EXTS, type GateIssue, lineColAt, relPosix } from "./types.core.js";

const TS_DIRECTIVE_RE = /^(?:\/\/|\/\*)\s*(?:@ts-expect-error\b|biome-ignore(?:-all)?\b|jscpd:)/;
const SQL_DIRECTIVE_RE = /^--\s*@(?:cell|key|optional|fence-cols|priority)\b/;
const SH_DIRECTIVE_RE = /^#\s*shellcheck\b/;
const HASH_EXTS: ReadonlySet<string> = new Set([".yml", ".yaml", ".toml"]);
const HASH_BASES: ReadonlySet<string> = new Set([".gitignore", ".gitattributes"]);
const JSON_EXTS: ReadonlySet<string> = new Set([".json", ".manifest", ".capcli-root"]);

function pushTextIssue(rel: string, text: string, offset: number, rule: string, message: string, issues: GateIssue[]): void {
  const pos = lineColAt(text, offset);
  issues.push({ file: rel, line: pos.line, col: pos.col, rule, message });
}

function pushCommentIssue(rel: string, text: string, offset: number, issues: GateIssue[]): void {
  pushTextIssue(rel, text, offset, "no-comments", "comments are banned; only shebang and functional directives survive", issues);
}

function collectCommentRanges(sf: ts.SourceFile, text: string): Map<string, ts.CommentRange> {
  const ranges = new Map<string, ts.CommentRange>();
  const visit = (node: ts.Node): void => {
    for (const range of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) ranges.set(`${range.pos}-${range.end}`, range);
    for (const range of ts.getTrailingCommentRanges(text, node.getFullStart()) ?? []) ranges.set(`${range.pos}-${range.end}`, range);
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return ranges;
}

function checkTsComments(text: string, rel: string, issues: GateIssue[], programSf?: ts.SourceFile): void {
  const sf = programSf ?? ts.createSourceFile(rel, text, ts.ScriptTarget.ESNext, true);
  for (const range of collectCommentRanges(sf, text).values()) {
    if (!TS_DIRECTIVE_RE.test(text.slice(range.pos, range.end))) pushCommentIssue(rel, text, range.pos, issues);
  }
}

interface QuoteStep {
  readonly quote: string;
  readonly skip: boolean;
}

function quoteStep(quote: string, ch: string): QuoteStep {
  if (quote === "'") return { quote: ch === "'" ? "" : quote, skip: false };
  if (quote === '"') return { quote: ch === '"' ? "" : quote, skip: ch === "\\" };
  return { quote: ch === "'" || ch === '"' ? ch : "", skip: false };
}

function hashCommentOffset(line: string): number {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote === "" && ch === "#" && (i === 0 || /[\s;|&()]/.test(line[i - 1] ?? ""))) return i;
    const step = quoteStep(quote, ch);
    quote = step.quote;
    if (step.skip) i++;
  }
  return -1;
}

function checkHashLine(text: string, rel: string, line: string, offset: number, shell: boolean, issues: GateIssue[]): void {
  const at = hashCommentOffset(line);
  if (at >= 0 && !(shell && SH_DIRECTIVE_RE.test(line.slice(at)))) pushCommentIssue(rel, text, offset + at, issues);
}

function heredocOf(line: string, shell: boolean): string {
  if (!shell) return "";
  const match = /<<-?\s*'?([A-Za-z_][A-Za-z0-9_]*)'?/.exec(line);
  return match?.[1] ?? "";
}

function checkHashComments(text: string, rel: string, issues: GateIssue[], shell: boolean): void {
  const lines = text.split("\n");
  let heredoc = "";
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (heredoc !== "") {
      if (line.trim() === heredoc) heredoc = "";
    } else if (!(i === 0 && line.startsWith("#!"))) {
      checkHashLine(text, rel, line, offset, shell, issues);
      heredoc = heredocOf(line, shell);
    }
    offset += line.length + 1;
  }
}

function sqlLineCommentEnd(text: string, rel: string, at: number, issues: GateIssue[]): number {
  const end = text.indexOf("\n", at);
  const stop = end === -1 ? text.length : end;
  if (!SQL_DIRECTIVE_RE.test(text.slice(at, stop))) pushCommentIssue(rel, text, at, issues);
  return stop;
}

function sqlBlockCommentEnd(text: string, rel: string, at: number, issues: GateIssue[]): number {
  pushCommentIssue(rel, text, at, issues);
  const end = text.indexOf("*/", at + 2);
  return end === -1 ? text.length : end + 1;
}

function checkSqlComments(text: string, rel: string, issues: GateIssue[]): void {
  let quote = false;
  for (let i = 0; i < text.length; i++) {
    const pair = text.slice(i, i + 2);
    if (quote) {
      if (pair === "''") i++;
      else if (text[i] === "'") quote = false;
    } else if (text[i] === "'") quote = true;
    else if (pair === "--") i = sqlLineCommentEnd(text, rel, i, issues);
    else if (pair === "/*") i = sqlBlockCommentEnd(text, rel, i, issues);
  }
}

function checkMarkdownComments(text: string, rel: string, issues: GateIssue[]): void {
  let at = text.indexOf("<!--");
  while (at >= 0) {
    pushCommentIssue(rel, text, at, issues);
    at = text.indexOf("<!--", at + 4);
  }
}

function checkJsonComments(text: string, rel: string, issues: GateIssue[]): void {
  try {
    JSON.parse(text);
  } catch {
    issues.push({ file: rel, line: 1, col: 1, rule: "invalid-json", message: "invalid JSON or comment in JSON file" });
  }
}

type CommentChecker = (text: string, rel: string, issues: GateIssue[], programSf?: ts.SourceFile) => void;

function checkerFor(ext: string, base: string, rel: string): CommentChecker | null {
  if (rel.startsWith(".githooks/")) return (text, relPath, issues) => checkHashComments(text, relPath, issues, true);
  if (CODE_EXTS.has(ext)) return checkTsComments;
  if (ext === ".sh") return (text, rel, issues) => checkHashComments(text, rel, issues, true);
  if (ext === ".sql") return checkSqlComments;
  if (HASH_EXTS.has(ext) || HASH_BASES.has(base)) return (text, rel, issues) => checkHashComments(text, rel, issues, false);
  if (ext === ".md") return checkMarkdownComments;
  if (ext === ".py" || ext === ".jsonc")
    return (text, relPath, issues) => {
      pushTextIssue(relPath, text, 0, "foreign-suffix", `foreign file type '${ext}' forbidden; suffix whitelist is closed`, issues);
    };
  if (JSON_EXTS.has(ext)) return checkJsonComments;
  return null;
}

export function checkAllComments(
  rootDir: string,
  files: readonly string[],
  issues: GateIssue[],
  programSfs?: ReadonlyMap<string, ts.SourceFile>,
): void {
  for (const filePath of files) {
    if (!existsSync(filePath)) continue;
    const rel = relPosix(rootDir, filePath);
    const checker = checkerFor(extname(rel), rel.split("/").pop() ?? "", rel);
    const programSf = programSfs?.get(rel);
    if (checker !== null) checker(programSf?.text ?? readFileSync(filePath, "utf8"), rel, issues, programSf);
  }
}

function normalizeBinTarget(packageRel: string, target: string): string | null {
  const dir = packageRel.includes("/") ? packageRel.slice(0, packageRel.lastIndexOf("/")) : "";
  const segments: string[] = [];
  for (const segment of `${dir}/${target}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

function binValuesOf(bin: ts.Expression): string[] {
  const values: string[] = [];
  if (ts.isStringLiteral(bin)) values.push(bin.text);
  if (ts.isObjectLiteralExpression(bin)) {
    for (const entry of bin.properties)
      if (ts.isPropertyAssignment(entry) && ts.isStringLiteral(entry.initializer)) values.push(entry.initializer.text);
  }
  return values;
}

function declaredBinTargetsOf(filePath: string, rel: string): string[] {
  const obj = parseJsonObject(filePath);
  if (obj === null) return [];
  const targets: string[] = [];
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name) || prop.name.text !== "bin") continue;
    for (const value of binValuesOf(prop.initializer)) {
      const normalized = normalizeBinTarget(rel, value);
      if (normalized !== null) targets.push(normalized);
    }
  }
  return targets;
}

export function collectDeclaredBinTargets(rootDir: string, files: readonly string[]): ReadonlySet<string> {
  const targets = new Set<string>();
  for (const filePath of files) {
    const rel = relPosix(rootDir, filePath);
    if (!/^(?:package\.json|(?:packages|extensions)\/[^/]+\/package\.json)$/.test(rel)) continue;
    if (!existsSync(filePath)) continue;
    for (const target of declaredBinTargetsOf(filePath, rel)) targets.add(target);
  }
  return targets;
}

function isBinEntryFile(rel: string, binTargets: ReadonlySet<string> | undefined): boolean {
  if (binTargets?.has(rel)) return true;
  const base = rel.split("/").pop() ?? "";
  return /(?:^|[-_.])bin(?:\.|$)/.test(base);
}

export function checkSourceFileComments(sf: ts.SourceFile, rel: string, issues: GateIssue[], binTargets?: ReadonlySet<string>): void {
  if (sf.text.startsWith("#!") && !isBinEntryFile(rel, binTargets)) {
    issues.push({ file: rel, line: 1, col: 1, rule: "shebang-scope", message: "shebang allowed only in bin entry files" });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) {
      pushTextIssue(rel, sf.text, node.getStart(sf), "no-standalone-string", "standalone string statement forbidden", issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
