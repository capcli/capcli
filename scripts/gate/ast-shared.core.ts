import ts from "typescript";

export interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

export function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

export function walkDescendants(root: ts.Node, visit: (node: ts.Node) => void): void {
  const walk = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, walk);
  };
  ts.forEachChild(root, walk);
}

export function findAncestor(node: ts.Node, pred: (ancestor: ts.Node) => boolean): ts.Node | null {
  let curr: ts.Node | undefined = node.parent;
  while (curr !== undefined) {
    if (pred(curr)) return curr;
    curr = curr.parent;
  }
  return null;
}
