import {
  type CellFixtureTurn,
  type CellManifest,
  type Diagnostic,
  FROZEN_LIMITS,
  createDiagnostic,
} from "@capcli/protocol";
import ts from "typescript";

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

const parseTs = (sourceText: string): ts.SourceFile =>
  ts.createSourceFile("module.ts", sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

const isFuncLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node);

function complexityOf(fn: ts.FunctionLikeDeclaration): number {
  let score = 1;
  const count = (node: ts.Node): void => {
    if (node !== fn && isFuncLike(node)) return;
    if (BRANCH_KINDS.has(node.kind)) score += 1;
    if (ts.isBinaryExpression(node) && BRANCH_OPS.has(node.operatorToken.kind)) score += 1;
    ts.forEachChild(node, count);
  };
  count(fn);
  return score;
}

export function computeModuleComplexitiesCore(sourceText: string): readonly number[] {
  const sf = parseTs(sourceText);
  const out: number[] = [];
  const visit = (node: ts.Node): void => {
    if (isFuncLike(node) && node.body !== undefined) out.push(complexityOf(node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function enforceVerifyCeilingsCore(
  manifest: CellManifest,
  fixtures: readonly CellFixtureTurn[],
  complexities: readonly number[],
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
  complexities.forEach((c, i) => check(c, FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY, `fn[${i}] complexity`));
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
