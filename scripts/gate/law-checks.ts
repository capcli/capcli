import ts from "typescript";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";

const BANNED_REFLECTION_IDENTIFIERS: ReadonlySet<string> = new Set(["applyWithArg", "ownPropValue", "createWithDescriptors"]);
const DYFFR_FREE_PACKAGES: ReadonlySet<string> = new Set(["protocol", "runtime", "sdk", "engine", "governance"]);

function checkDyffrFree(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  const pkg = relPath.split("/")[1] ?? "";
  if (!DYFFR_FREE_PACKAGES.has(pkg)) return;
  const lines = sf.text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/dyffr/i.test(lines[i] ?? ""))
      issues.push({
        file: relPath,
        line: i + 1,
        col: 1,
        rule: "dyffr-free",
        message: `'dyffr' identifier/string forbidden in packages/${pkg}/src; the @dyffr edge lives in surface/client only`,
      });
  }
}

function unwrapType(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unwrapType(node.type) : node;
}

function checkParameter(sf: ts.SourceFile, relPath: string, node: ts.ParameterDeclaration, issues: GateIssue[]): void {
  if (node.type !== undefined && unwrapType(node.type).kind === ts.SyntaxKind.NeverKeyword)
    addNodeIssue(sf, relPath, node, "no-never-param", "'(x: never) =>' parameter forbidden; narrow from unknown", issues);
  const innerClockFile = relPath.endsWith(".wire.ts") || relPath.endsWith(".repo.ts");
  if (!innerClockFile || node.initializer === undefined) return;
  const isNowMsCall =
    ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) && node.initializer.expression.text === "nowMs";
  const isNowMsName = ts.isIdentifier(node.name) && node.name.text === "nowMs";
  if (isNowMsCall || isNowMsName)
    addNodeIssue(
      sf,
      relPath,
      node,
      "clock-law",
      "inner *.wire.ts/*.repo.ts require explicit nowMs: number (no nowMs = 0, no = nowMs() default); only top-level wire entrypoints call nowMs()",
      issues,
    );
}

function checkRepoRuntimeImport(sf: ts.SourceFile, relPath: string, node: ts.ImportDeclaration, issues: GateIssue[]): void {
  if (!relPath.endsWith(".repo.ts")) return;
  if (!ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "@capcli/runtime") return;
  const bindings = node.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) {
    addNodeIssue(sf, relPath, node, "repo-runtime-import", "*.repo.ts may import only { SqliteSession } from @capcli/runtime", issues);
    return;
  }
  for (const el of bindings.elements) {
    const name = (el.propertyName ?? el.name).text;
    if (name !== "SqliteSession")
      addNodeIssue(
        sf,
        relPath,
        el,
        "repo-runtime-import",
        `*.repo.ts may import only SqliteSession from @capcli/runtime, not '${name}'`,
        issues,
      );
  }
}

function checkTypesRuntimeValues(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!relPath.endsWith(".types.ts")) return;
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) || ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt))
      addNodeIssue(
        sf,
        relPath,
        stmt,
        "types-runtime-value",
        "*.types.ts holds zero runtime values; move implementation to *.core.ts/*.wire.ts",
        issues,
      );
  }
}

function checkIdentifierNode(sf: ts.SourceFile, relPath: string, pkg: string, node: ts.Node, issues: GateIssue[]): void {
  if (!ts.isIdentifier(node)) return;
  if (BANNED_REFLECTION_IDENTIFIERS.has(node.text))
    addNodeIssue(sf, relPath, node, "banned-reflection", `'${node.text}' forbidden; narrow from unknown with explicit decoders`, issues);
  if (pkg === "governance" && node.text === "bumpWriteSeq")
    addNodeIssue(
      sf,
      relPath,
      node,
      "governance-write-seq",
      "governance must never call bumpWriteSeq (pending_applies does not advance runtime_meta.write_seq)",
      issues,
    );
}

function checkClockCall(sf: ts.SourceFile, relPath: string, node: ts.Node, issues: GateIssue[]): void {
  if (!relPath.endsWith(".repo.ts") || !ts.isCallExpression(node)) return;
  if (ts.isIdentifier(node.expression) && node.expression.text === "nowMs")
    addNodeIssue(sf, relPath, node, "clock-law", "*.repo.ts must not call nowMs(); require explicit nowMs: number", issues);
}

export function checkLawInSourceFile(sf: ts.SourceFile, relPath: string, issues: GateIssue[]): void {
  if (!isProductSrc(relPath)) return;
  checkDyffrFree(sf, relPath, issues);
  checkTypesRuntimeValues(sf, relPath, issues);
  const pkg = relPath.split("/")[1] ?? "";
  const visit = (node: ts.Node): void => {
    checkIdentifierNode(sf, relPath, pkg, node, issues);
    if (node.kind === ts.SyntaxKind.ObjectKeyword)
      addNodeIssue(
        sf,
        relPath,
        node,
        "no-object-type",
        "'object' type forbidden (incl. JcsValue | object); use unknown with narrowing or a named type",
        issues,
      );
    if (ts.isParameter(node)) checkParameter(sf, relPath, node, issues);
    if (ts.isImportDeclaration(node)) checkRepoRuntimeImport(sf, relPath, node, issues);
    checkClockCall(sf, relPath, node, issues);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
