import { type CellFixtureTurn, type CellManifest, DiagCode, type Diagnostic, FROZEN_LIMITS, createDiagnostic } from "@capcli/protocol";
import ts from "typescript";
import { isFuncLike } from "./ast-util.core.js";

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
    ? [
        createDiagnostic({
          code: DiagCode.E_VERIFY_AST,
          remedy: `cell ${cellId} ${label} ${measured} exceeds ${ceiling}`,
          culprit: "cell",
          measured,
          ceiling,
        }),
      ]
    : [];

const duplicateFixtureDiags = (cellId: string, fixtures: readonly CellFixtureTurn[]): readonly Diagnostic[] => {
  const seen = new Set<string>();
  const diags: Diagnostic[] = [];
  for (const f of fixtures) {
    if (seen.has(f.name))
      diags.push(createDiagnostic({ code: DiagCode.E_VERIFY_AST, remedy: `cell ${cellId} duplicate fixture ${f.name}`, culprit: "cell" }));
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
    ...(manifest.doc.trim().length === 0
      ? [createDiagnostic({ code: DiagCode.E_VERIFY_AST, remedy: `cell ${manifest.id} missing doc()`, culprit: "cell" })]
      : []),
    ...(summaryBad
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_AST,
            remedy: `cell ${manifest.id} summary length invalid`,
            culprit: "cell",
            measured: manifest.summary?.length,
            ceiling: FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS,
          }),
        ]
      : []),
    ...(fixtures.length === 0 && !manifest.retired
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_AST,
            remedy: `cell ${manifest.id} requires at least one fixture`,
            culprit: "cell",
            measured: 0,
            ceiling: 1,
          }),
        ]
      : []),
    ...duplicateFixtureDiags(manifest.id, fixtures),
  ];
}

export function enforceLibCeilingsCore(libFileLocs: readonly number[], label = "lib"): readonly Diagnostic[] {
  const total = libFileLocs.reduce((sum, n) => sum + n, 0);
  return [
    ...libFileLocs.flatMap((loc, i) =>
      loc > FROZEN_LIMITS.MAX_LIB_FILE_LOC
        ? [
            createDiagnostic({
              code: DiagCode.E_VERIFY_AST,
              remedy: `${label} file[${i}] ${loc} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_FILE_LOC}`,
              culprit: "cell",
              measured: loc,
              ceiling: FROZEN_LIMITS.MAX_LIB_FILE_LOC,
            }),
          ]
        : [],
    ),
    ...(total > FROZEN_LIMITS.MAX_LIB_TOTAL_LOC
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_AST,
            remedy: `${label} total ${total} LOC exceeds ${FROZEN_LIMITS.MAX_LIB_TOTAL_LOC}`,
            culprit: "cell",
            measured: total,
            ceiling: FROZEN_LIMITS.MAX_LIB_TOTAL_LOC,
          }),
        ]
      : []),
  ];
}

export function enforceModuleLibCeilingsCore(moduleLibFileLocs: Readonly<Record<string, readonly number[]>>): readonly Diagnostic[] {
  return Object.keys(moduleLibFileLocs)
    .sort()
    .flatMap((moduleId) => enforceLibCeilingsCore(moduleLibFileLocs[moduleId] ?? [], `module ${moduleId} lib`));
}
