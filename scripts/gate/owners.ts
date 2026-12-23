import ts from "typescript";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.js";

interface SourceEntry {
  readonly rel: string;
  readonly sf: ts.SourceFile;
}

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
    owners: ["packages/engine/src/vault.wire.ts", "packages/engine/src/vault.adapter.ts"],
    reason: "vault mutations owned by vault module",
  },
  {
    pattern: /(?:PendingAppl|LiveCellsByType|AffectedCells)/,
    owners: ["packages/engine/src/sqlite-applies.wire.ts", "packages/engine/src/sqlite-cells.wire.ts"],
    reason: "applies/cells queries belong outside sqlite-permits",
  },
  {
    pattern: /^(?:readColdJournal|deleteArchivedJournal)/,
    owners: ["packages/engine/src/sqlite-journal.wire.ts"],
    reason: "journal archival owned by sqlite-journal",
  },
  {
    pattern: /^(?:verifyBundleSig|assertClosedSigKeys|parseManifestFile|bundleTrustAnchor)$/,
    owners: ["packages/governance/src/bundle-manifest.core.ts"],
    reason: "single bundle signature verifier",
  },
  {
    pattern: /^(?:resolvePartitionKey|partitionKey)/,
    owners: ["packages/protocol/src/partition.core.ts"],
    reason: "partition-key logic owned by protocol",
  },
  { pattern: /^(?:extractShellArgs|parseArgv)/, owners: ["packages/cli/src/argv.adapter.ts"], reason: "single argv parser" },
  { pattern: /^wrapFsErr$/, owners: ["packages/runtime/src/fs-safe.adapter.ts"], reason: "single FS error wrapper" },
  { pattern: /^isLoopback(?:Host|Address)/, owners: ["packages/protocol/src/url.core.ts"], reason: "single loopback predicate" },
  {
    pattern: /^has(?:Ctrl|Control|ForbiddenString)Char/,
    owners: ["packages/protocol/src/primitives.core.ts"],
    reason: "single control-char check",
  },
  { pattern: /^reqSql(?:Str|Num)/, owners: ["packages/engine/src/sqlite-row.core.ts"], reason: "single SQL row decoder" },
];

const REQUIRED_EDGES: readonly RequiredEdge[] = [
  {
    from: "packages/engine/src/dispatch-dryrun.core.ts",
    mustImport: ["packages/engine/src/dispatch-turn.core.ts", "packages/engine/src/fence.core.ts"],
    reason: "dry-run must share live admission and fence policy",
  },
  {
    from: "packages/governance/src/bundle-verify.core.ts",
    mustImport: ["packages/governance/src/bundle-manifest.core.ts"],
    reason: "single bundle manifest/signature verifier",
  },
];

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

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

function checkFileOwners(entry: SourceEntry, issues: GateIssue[]): void {
  if (!isProductSrc(entry.rel) || entry.rel.endsWith("/src/index.ts")) return;
  for (const stmt of entry.sf.statements) {
    if (isExported(stmt)) checkOwnedStatement(entry, stmt, issues);
  }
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
