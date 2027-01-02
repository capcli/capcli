import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { ROOT_DIR, packageBuildOrder } from "../shared.wire.js";
import { moduleSpecifierOf } from "./ast-shared.core.js";
import { countLines, listFilesByExtension } from "./types.core.js";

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

function importEdgesOf(rootDir: string, files: readonly string[], programSfs?: ReadonlyMap<string, ts.SourceFile>): Map<string, number> {
  const edges = new Map<string, number>();
  for (const file of files) {
    const rel = file.startsWith(rootDir) ? file.slice(rootDir.length + 1).replaceAll("\\", "/") : file;
    const sf = programSfs?.get(rel) ?? ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
    const visit = (node: ts.Node): void => {
      const spec = moduleSpecifierOf(node, "literal", true);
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
    srcLines += countLines(readFileSync(file, "utf8"));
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

function metaObjectOf(init: ts.Expression | undefined): ts.ObjectLiteralExpression | null {
  let curr = init;
  for (;;) {
    if (curr === undefined) return null;
    if (ts.isObjectLiteralExpression(curr)) return curr;
    if (ts.isSatisfiesExpression(curr) || ts.isParenthesizedExpression(curr)) curr = curr.expression;
    else if (ts.isCallExpression(curr)) curr = curr.arguments[0];
    else return null;
  }
}

function parseDiagnostics(rootDir: string, programSfs?: ReadonlyMap<string, ts.SourceFile>): DiagRow[] {
  const file = join(rootDir, "packages", "protocol", "src", "diagnostics.core.ts");
  const sf =
    programSfs?.get("packages/protocol/src/diagnostics.core.ts") ??
    ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
  const rows: DiagRow[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "DIAGNOSTIC_META") {
      const obj = metaObjectOf(node.initializer);
      for (const prop of obj?.properties ?? []) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        if (ts.isArrayLiteralExpression(prop.initializer)) {
          const [domain, exit] = prop.initializer.elements;
          if (domain !== undefined && exit !== undefined && ts.isStringLiteral(domain) && ts.isNumericLiteral(exit))
            rows.push({ code: prop.name.text, domain: domain.text, exit: Number(exit.text) });
        } else if (ts.isObjectLiteralExpression(prop.initializer)) {
          let domain: string | null = null;
          let exit: number | null = null;
          for (const field of prop.initializer.properties) {
            if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name)) continue;
            if (field.name.text === "domain" && ts.isStringLiteral(field.initializer)) domain = field.initializer.text;
            if (field.name.text === "exit_code" && ts.isNumericLiteral(field.initializer)) exit = Number(field.initializer.text);
          }
          if (domain !== null && exit !== null) rows.push({ code: prop.name.text, domain, exit });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (rows.length === 0) throw new Error("package-graph: no DIAGNOSTIC_META parsed from protocol diagnostics.core.ts");
  return rows;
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
    `Packages: **${pkgs.length}**. DAG: \`protocol -> {runtime, sdk, wire} -> {engine, io-server, sql-view-server} -> governance -> surface -> cli\` (client imports only protocol + runtime; cli imports client + surface + engine + io-server + sql-view-server + wire directly and declares no governance edge; surface declares no @capcli/sdk edge); \`protocol -> {sdk, wire} -> ext-sdk\` is a strict leaf imported by zero packages.`,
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
