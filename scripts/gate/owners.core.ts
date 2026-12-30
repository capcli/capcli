import ts from "typescript";
import { type SourceEntry, isExported } from "./ast-shared.core.js";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.core.js";

interface OwnerRule {
  readonly pattern: RegExp;
  readonly owners: readonly string[];
  readonly reason: string;
}

interface RequiredEdge {
  readonly from: string;
  readonly mustImport: readonly string[];
  readonly reason: string;
}

const OWNER_RULES: readonly OwnerRule[] = [
  {
    pattern: /^(?:sign|verify|generate)Ed25519/,
    owners: ["packages/runtime/src/crypto.adapter.ts"],
    reason: "Ed25519 owned by crypto.adapter",
  },
  { pattern: /^timingSafe/, owners: ["packages/runtime/src/crypto.adapter.ts"], reason: "timing-safe compare owned by crypto.adapter" },
  {
    pattern: /^(?:set|delete|rotate)VaultSecret/,
    owners: ["packages/io-server/src/vault.wire.ts"],
    reason: "vault mutations owned by io-server vault module",
  },
  {
    pattern: /^(?:insert|approve|reject|expire)PendingApply/,
    owners: ["packages/governance/src/pending-apply.wire.ts"],
    reason: "pending_applies owned by governance table-owner wire",
  },
  {
    pattern: /(?:LiveCellsByType|AffectedCells)/,
    owners: ["packages/engine/src/cell.wire.ts"],
    reason: "cell queries owned by engine cell table-owner wire",
  },
  {
    pattern: /^(?:readColdJournal|deleteArchivedJournal)/,
    owners: ["packages/engine/src/journal.wire.ts"],
    reason: "journal archival owned by journal table-owner wire",
  },
  {
    pattern: /^(?:verifyBundleSig|assertClosedSigKeys|parseManifestFile|bundleTrustAnchor)$/,
    owners: ["packages/governance/src/bundle-trust.wire.ts"],
    reason: "single bundle signature verifier",
  },
  {
    pattern: /^(?:resolvePartitionKey|partitionKey)/,
    owners: ["packages/protocol/src/partition.core.ts"],
    reason: "partition-key logic owned by protocol",
  },
  {
    pattern: /^parseShellInvocation$/,
    owners: ["packages/client/src/cli-parse.core.ts"],
    reason: "single argv/shell parser",
  },
  { pattern: /^buildCliHelpText$/, owners: ["packages/client/src/cli-help.core.ts"], reason: "single CLI help builder" },
  { pattern: /^wrapFsErr$/, owners: ["packages/runtime/src/fs.adapter.ts"], reason: "single FS error wrapper" },
  { pattern: /^isLoopback(?:Host|Address)/, owners: ["packages/protocol/src/url.core.ts"], reason: "single loopback predicate" },
  {
    pattern: /^has(?:Ctrl|Control|ForbiddenString)Char/,
    owners: ["packages/protocol/src/ids.core.ts"],
    reason: "single control-char check",
  },
  { pattern: /^reqSql(?:Str|Num|Blob)/, owners: ["packages/protocol/src/decode.core.ts"], reason: "single SQL row decoder" },
];

const REQUIRED_EDGES: readonly RequiredEdge[] = [];

function checkOwnedExport(sf: ts.SourceFile, rel: string, node: ts.Node, name: string, issues: GateIssue[]): void {
  for (const rule of OWNER_RULES) {
    if (!rule.pattern.test(name) || rule.owners.includes(rel)) continue;
    addNodeIssue(sf, rel, node, "wrong-owner", `'${name}' belongs in ${rule.owners.join(" or ")} (${rule.reason})`, issues);
  }
}

function checkOwnedStatement(entry: SourceEntry, stmt: ts.Statement, issues: GateIssue[]): void {
  if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
  else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
  else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt))
    checkOwnedExport(entry.sf, entry.rel, stmt, stmt.name.text, issues);
  else if (ts.isVariableStatement(stmt)) {
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name)) checkOwnedExport(entry.sf, entry.rel, d, d.name.text, issues);
    }
  }
}

function nestedOwnerName(entry: SourceEntry, node: ts.Node): string | null {
  if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && ts.isFunctionLike(node.initializer)) return node.name.text;
  if (ts.isFunctionDeclaration(node) && node.name !== undefined && !ts.isSourceFile(node.parent)) return node.name.text;
  void entry;
  return null;
}

function nestedVarOwnerName(node: ts.Node): string | null {
  const fnValued =
    (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    ts.isFunctionLike(node.initializer);
  return fnValued && ts.isIdentifier(node.name) ? node.name.text : null;
}

function checkNestedOwners(entry: SourceEntry, issues: GateIssue[]): void {
  const visit = (node: ts.Node): void => {
    const name = nestedOwnerName(entry, node) ?? nestedVarOwnerName(node);
    if (name !== null) checkOwnedExport(entry.sf, entry.rel, node, name, issues);
    else if (ts.isExportSpecifier(node) && !entry.rel.endsWith("/src/index.ts")) {
      checkOwnedExport(entry.sf, entry.rel, node, node.name.text, issues);
      if (node.propertyName !== undefined) checkOwnedExport(entry.sf, entry.rel, node, node.propertyName.text, issues);
    }
    ts.forEachChild(node, visit);
  };
  visit(entry.sf);
}

function checkFileOwners(entry: SourceEntry, issues: GateIssue[]): void {
  if (!isProductSrc(entry.rel)) return;
  if (!entry.rel.endsWith("/src/index.ts")) {
    for (const stmt of entry.sf.statements) {
      if (isExported(stmt)) checkOwnedStatement(entry, stmt, issues);
    }
  }
  checkNestedOwners(entry, issues);
}

export function checkOwnersAndRequiredEdges(
  activeSfs: readonly SourceEntry[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  issues: GateIssue[],
): void {
  const present = new Set<string>();
  for (const entry of activeSfs) {
    present.add(entry.rel);
    checkFileOwners(entry, issues);
  }
  for (const req of REQUIRED_EDGES) {
    if (!present.has(req.from)) continue;
    const targets = edges.get(req.from);
    for (const target of req.mustImport) {
      if (!(targets?.has(target) ?? false)) {
        issues.push({ file: req.from, line: 1, col: 1, rule: "required-edge", message: `must import '${target}' (${req.reason})` });
      }
    }
  }
}
