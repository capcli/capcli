import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { ROOT_DIR, packageBuildOrder } from "../shared.wire.js";
import { listFilesByExtension } from "./types.core.js";

const ROLES: readonly string[] = ["types", "core", "adapter", "wire", "index", "other"];

interface PkgInfo {
  readonly dir: string;
  readonly name: string;
  readonly deps: readonly string[];
  readonly roleCounts: Readonly<Record<string, number>>;
  readonly srcFiles: number;
  readonly srcLines: number;
  readonly testFiles: number;
  readonly importEdges: ReadonlyMap<string, number>;
}

const listTsFiles = (dir: string): string[] => listFilesByExtension(dir, ".ts").toSorted();

function roleOf(file: string): string {
  const base = basename(file);
  if (base === "index.ts") return "index";
  for (const role of ROLES) if (base.endsWith(`.${role}.ts`)) return role;
  return "other";
}

function callSpecifierOf(node: ts.CallExpression): string | null {
  const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isImport && !isRequire) return null;
  const arg = node.arguments[0];
  return arg !== undefined && ts.isStringLiteral(arg) ? arg.text : null;
}

function specifierOf(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : null;
  }
  if (ts.isCallExpression(node)) return callSpecifierOf(node);
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
    return node.argument.literal.text;
  return null;
}

function importEdgesOf(rootDir: string, files: readonly string[], programSfs?: ReadonlyMap<string, ts.SourceFile>): Map<string, number> {
  const edges = new Map<string, number>();
  for (const file of files) {
    const rel = file.startsWith(rootDir) ? file.slice(rootDir.length + 1).replaceAll("\\", "/") : file;
    const sf = programSfs?.get(rel) ?? ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
    const visit = (node: ts.Node): void => {
      const spec = specifierOf(node);
      if (spec !== null && !spec.startsWith(".") && !spec.startsWith("node:") && !spec.startsWith("bun:")) {
        const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? spec);
        edges.set(pkg, (edges.get(pkg) ?? 0) + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return edges;
}

function readPkg(rootDir: string, dir: string, programSfs?: ReadonlyMap<string, ts.SourceFile>): PkgInfo {
  const pkgJson: { name: string; dependencies?: Record<string, string> } = JSON.parse(
    readFileSync(join(rootDir, "packages", dir, "package.json"), "utf8"),
  );
  const srcFiles = listTsFiles(join(rootDir, "packages", dir, "src"));
  const roleCounts: Record<string, number> = {};
  let srcLines = 0;
  for (const file of srcFiles) {
    roleCounts[roleOf(file)] = (roleCounts[roleOf(file)] ?? 0) + 1;
    srcLines += readFileSync(file, "utf8").split("\n").length;
  }
  return {
    dir,
    name: pkgJson.name,
    deps: Object.keys(pkgJson.dependencies ?? {}).toSorted(),
    roleCounts,
    srcFiles: srcFiles.length,
    srcLines,
    testFiles: listTsFiles(join(rootDir, "packages", dir, "test")).filter((f) => f.endsWith(".test.ts")).length,
    importEdges: importEdgesOf(rootDir, srcFiles, programSfs),
  };
}

interface DiagRow {
  readonly code: string;
  readonly domain: string;
  readonly exit: number;
}

function stringArrayOf(init: ts.Expression | undefined): string[] {
  const arr = init !== undefined && ts.isCallExpression(init) ? init.arguments[0] : init;
  if (arr === undefined || !ts.isArrayLiteralExpression(arr)) return [];
  return arr.elements.filter(ts.isStringLiteral).map((el) => el.text);
}

function objectOf(init: ts.Expression | undefined): ts.ObjectLiteralExpression | null {
  const obj = init !== undefined && ts.isCallExpression(init) ? init.arguments[0] : init;
  return obj !== undefined && ts.isObjectLiteralExpression(obj) ? obj : null;
}

function forEachObjectProp(init: ts.Expression | undefined, fn: (name: string, initializer: ts.Expression) => void): void {
  const obj = objectOf(init);
  if (obj === null) return;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) fn(prop.name.text, prop.initializer);
  }
}

function collectExitCodes(init: ts.Expression | undefined, out: Map<string, number>): void {
  forEachObjectProp(init, (name, initializer) => {
    if (ts.isNumericLiteral(initializer)) out.set(name, Number(initializer.text));
  });
}

function collectDomainRanges(init: ts.Expression | undefined, out: [number, string][]): void {
  if (init === undefined || !ts.isArrayLiteralExpression(init)) return;
  for (const el of init.elements) {
    if (!ts.isArrayLiteralExpression(el)) continue;
    const [end, domain] = el.elements;
    if (end !== undefined && domain !== undefined && ts.isNumericLiteral(end) && ts.isStringLiteral(domain))
      out.push([Number(end.text), domain.text]);
  }
}

function collectExitOverrides(init: ts.Expression | undefined, out: Map<string, string>): void {
  forEachObjectProp(init, (name, initializer) => {
    if (ts.isPropertyAccessExpression(initializer)) out.set(name, initializer.name.text);
  });
}

interface DiagTables {
  codes: string[];
  ranges: [number, string][];
  exitByName: Map<string, number>;
  overrideByCode: Map<string, string>;
}

function collectDiagDeclaration(node: ts.Node, tables: DiagTables): void {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
  if (node.name.text === "DIAGNOSTIC_CODES") tables.codes.push(...stringArrayOf(node.initializer));
  else if (node.name.text === "EXIT_CODES") collectExitCodes(node.initializer, tables.exitByName);
  else if (node.name.text === "DIAGNOSTIC_DOMAIN_RANGES") collectDomainRanges(node.initializer, tables.ranges);
  else if (node.name.text === "DIAGNOSTIC_EXIT_OVERRIDES") collectExitOverrides(node.initializer, tables.overrideByCode);
}

function parseDiagnostics(rootDir: string, programSfs?: ReadonlyMap<string, ts.SourceFile>): DiagRow[] {
  const file = join(rootDir, "packages", "protocol", "src", "diagnostics.core.ts");
  const sf =
    programSfs?.get("packages/protocol/src/diagnostics.core.ts") ??
    ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
  const tables: DiagTables = { codes: [], ranges: [], exitByName: new Map(), overrideByCode: new Map() };
  const visit = (node: ts.Node): void => {
    collectDiagDeclaration(node, tables);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (tables.codes.length === 0) throw new Error("package-graph: no DIAGNOSTIC_CODES parsed from protocol diagnostics.core.ts");
  return tables.codes.map((code, index) => {
    const domain = tables.ranges.find(([end]) => index < end)?.[1] ?? "apply";
    const override = tables.overrideByCode.get(code);
    const exit = override !== undefined ? (tables.exitByName.get(override) ?? 1) : (tables.exitByName.get("ERROR") ?? 1);
    return { code, domain, exit };
  });
}

export function renderPackageGraph(rootDir: string, programSfs?: ReadonlyMap<string, ts.SourceFile>): string {
  const order = packageBuildOrder(rootDir);
  const dirs = readdirSync(join(rootDir, "packages"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(rootDir, "packages", e.name, "package.json")))
    .map((e) => e.name)
    .toSorted((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
    });
  const pkgs = dirs.map((dir) => readPkg(rootDir, dir, programSfs));
  const diags = parseDiagnostics(rootDir, programSfs);
  const lines: string[] = [
    "# Package Graph (generated)",
    "",
    "Generated by `bun run scripts/gate/package-graph.wire.ts` from `packages/*/package.json`,",
    "source-file AST import edges, and `packages/protocol/src/diagnostics.core.ts`. Do not hand-edit counts.",
    "",
    `Packages: **${pkgs.length}**. DAG: \`protocol -> runtime -> sdk -> wire -> engine -> {io-server, sql-view-server} -> governance -> surface -> client -> cli\`; \`protocol -> {sdk, wire} -> ext-sdk\` is a strict leaf imported by zero packages.`,
    "",
    "## Packages",
    "",
    "| Package | Declared dependencies | Src files | Src lines | Test files | Roles (types/core/adapter/wire/index/other) |",
    "|---|---|---:|---:|---:|---|",
  ];
  for (const pkg of pkgs) {
    const roles = ROLES.map((r) => String(pkg.roleCounts[r] ?? 0)).join("/");
    lines.push(
      `| \`${pkg.name}\` (\`packages/${pkg.dir}\`) | ${pkg.deps.length > 0 ? pkg.deps.map((d) => `\`${d}\``).join(", ") : "—"} | ${pkg.srcFiles} | ${pkg.srcLines} | ${pkg.testFiles} | ${roles} |`,
    );
  }
  lines.push(
    "",
    "## Actual AST import edges (`src/` import/export/dynamic-import/require/import-type specifiers, external packages included)",
    "",
  );
  lines.push("| From | To | Specifiers |", "|---|---|---:|");
  for (const pkg of pkgs) {
    for (const [to, count] of [...pkg.importEdges.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
      if (to !== pkg.name) lines.push(`| \`${pkg.name}\` | \`${to}\` | ${count} |`);
    }
  }
  lines.push("", `## DiagnosticCode table (${diags.length} codes)`, "");
  lines.push("| Code | Domain | Exit |", "|---|---|---:|");
  for (const row of diags) lines.push(`| \`${row.code}\` | ${row.domain} | ${row.exit} |`);
  lines.push("");
  return lines.join("\n");
}

if (import.meta.main) {
  const rootDir = ROOT_DIR;
  const outPath = join(rootDir, "docs", "package-graph.md");
  const rendered = renderPackageGraph(rootDir);
  if (process.argv.includes("--check")) {
    const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    if (current !== rendered) {
      console.error("docs/package-graph.md is stale; run bun run scripts/gate/package-graph.wire.ts");
      process.exit(1);
    }
    console.log("docs/package-graph.md up to date");
  } else {
    writeFileSync(outPath, rendered);
    console.log(`wrote docs/package-graph.md (${rendered.split("\n").length} lines)`);
  }
}
