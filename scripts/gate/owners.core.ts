import ts from "typescript";
import type { SourceEntry } from "./ast-shared.core.js";
import { type GateIssue, addNodeIssue, isProductSrc } from "./types.core.js";

interface OwnerRule {
  readonly pattern: RegExp;
  readonly owners: readonly string[];
  readonly reason: string;
}

export const OWNER_RULES: readonly OwnerRule[] = [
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
    pattern: /(?:LiveCellsByType|AffectedCells)/,
    owners: ["packages/engine/src/cell.wire.ts"],
    reason: "cell queries owned by engine cell table-owner wire",
  },
  {
    pattern: /^(?:readColdJournal|deleteArchivedJournal)/,
    owners: ["packages/engine/src/journal-sweep.wire.ts"],
    reason: "journal archival owned by engine journal-sweep wire",
  },
  {
    pattern: /^(?:resolvePartitionKey|resolveCellPartitionKey|partitionKey)/,
    owners: ["packages/protocol/src/target.core.ts"],
    reason: "partition-key logic owned by protocol",
  },
  {
    pattern: /^parseArgv$/,
    owners: ["packages/client/src/cli-parse.core.ts"],
    reason: "single argv/shell parser",
  },
  { pattern: /^buildCliHelpText$/, owners: ["packages/client/src/cli-help.core.ts"], reason: "single CLI help builder" },
  { pattern: /^wrapFsErr$/, owners: ["packages/runtime/src/fs.adapter.ts"], reason: "single FS error wrapper" },
  { pattern: /^isLoopback(?:Host|Address)/, owners: ["packages/protocol/src/url.core.ts"], reason: "single loopback predicate" },
  {
    pattern: /^has(?:Ctrl|Control|ForbiddenString)Char/,
    owners: ["packages/protocol/src/constants.core.ts"],
    reason: "single control-char check",
  },
  { pattern: /^reqSql(?:Str|Num|Blob)/, owners: ["packages/runtime/src/sqlite.adapter.ts"], reason: "single SQL row decoder" },
  { pattern: /^decodeStruct$/, owners: ["packages/protocol/src/decode.core.ts"], reason: "single struct decoder" },
  { pattern: /^toErrorPayload$/, owners: ["packages/protocol/src/errors.core.ts"], reason: "single error payload builder" },
  { pattern: /^resolvePartition$/, owners: ["packages/protocol/src/target.core.ts"], reason: "single partition resolver" },
  { pattern: /^parseKeysetCursor$/, owners: ["packages/protocol/src/view.core.ts"], reason: "single keyset cursor parser" },
  {
    pattern: /^classifySchemaField$/,
    owners: ["packages/protocol/src/schema.core.ts"],
    reason: "single schema field classifier",
  },
  {
    pattern: /^decodeSchemaMetaMapCore$/,
    owners: ["packages/protocol/src/schema.core.ts"],
    reason: "single schema meta-map decoder",
  },
  { pattern: /^findVaultLeak$/, owners: ["packages/io-server/src/vault.core.ts"], reason: "single vault leak scanner" },
  { pattern: /^createSemaphore$/, owners: ["packages/runtime/src/semaphore.wire.ts"], reason: "single semaphore" },
  { pattern: /^makePhasedBuilder$/, owners: ["packages/sdk/src/builder.core.ts"], reason: "single phased builder" },
  {
    pattern: /^(?:is(?:Cell|Require|Grant|Kernel)RightCore|matchPermitRightCore|rankApprovalGateMessage)$/,
    owners: ["packages/protocol/src/gate.core.ts"],
    reason: "right grammar owned by protocol gate core",
  },
  {
    pattern: /^decodeBundleSchema$/,
    owners: ["packages/protocol/src/bundle.core.ts"],
    reason: "single bundle schema decoder",
  },
  {
    pattern: /^(?:encode|decode)TransportArchive$/,
    owners: ["packages/protocol/src/bundle.core.ts"],
    reason: "transport archive codec owned by protocol bundle core",
  },
  {
    pattern: /^(?:inspectZstdFrame|assertSingleZstdFrame|zstdCompressBytes|zstdDecompressBytesCapped)$/,
    owners: ["packages/runtime/src/crypto.adapter.ts"],
    reason: "zstd frame inspection and codec owned by runtime crypto adapter",
  },
  {
    pattern: /^emitContractsDtsCore$/,
    owners: ["packages/engine/src/contracts.core.ts"],
    reason: "contracts.d.ts emission owned by engine contracts core",
  },
  {
    pattern: /^computeModuleDigestCore$/,
    owners: ["packages/engine/src/bundle.wire.ts"],
    reason: "module digest owned by engine bundle wire",
  },
  {
    pattern: /^verifyHydratedBundleDir$/,
    owners: ["packages/engine/src/bundle-staged.wire.ts"],
    reason: "hydrated bundle verification owned by engine bundle-staged wire",
  },
  {
    pattern: /^(?:ensureBundleSigningKey|localBundleSigningKeyPath)$/,
    owners: ["packages/engine/src/bundle-trust.wire.ts"],
    reason: "bundle signing key owned by engine bundle-trust wire",
  },
];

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
  const before = issues.length;
  if (!entry.rel.endsWith("/src/index.ts")) {
    for (const stmt of entry.sf.statements) checkOwnedStatement(entry, stmt, issues);
  }
  checkNestedOwners(entry, issues);
  const seen = new Set<string>();
  const deduped = issues.splice(before).filter((issue) => {
    const key = `${issue.file}:${issue.line}:${issue.col}:${issue.rule}:${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  issues.push(...deduped);
}

export function checkOwners(activeSfs: readonly SourceEntry[], issues: GateIssue[]): void {
  for (const entry of activeSfs) checkFileOwners(entry, issues);
}

export function declaredSymbolNames(activeSfs: readonly SourceEntry[]): Set<string> {
  const names = new Set<string>();
  for (const entry of activeSfs) {
    if (!isProductSrc(entry.rel)) continue;
    const visit = (node: ts.Node): void => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node)) &&
        node.name !== undefined
      )
        names.add(node.name.text);
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) names.add(node.name.text);
      else if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) && ts.isIdentifier(node.name)) names.add(node.name.text);
      ts.forEachChild(node, visit);
    };
    visit(entry.sf);
  }
  return names;
}
