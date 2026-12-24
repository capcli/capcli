import ts from "typescript";

export interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

export function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}
