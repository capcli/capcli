import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { IS_WINDOWS } from "./shared.js";

const rootDir = resolve(import.meta.dir, "..");
const distDir = join(rootDir, "dist");
const assetsDir = join(distDir, "assets");
const STAGED_PACKAGES: readonly string[] = [
  "sdk",
  "protocol",
  "runtime",
  "wire",
  "client",
  "engine",
  "io-server",
  "sql-view-server",
  "governance",
];

function requirePath(path: string): string {
  if (!existsSync(path)) throw new Error(`compile: missing ${path}; run bun run build first`);
  return path;
}

function copyInto(src: string, destDir: string, name: string): void {
  mkdirSync(destDir, { recursive: true });
  cpSync(requirePath(src), join(destDir, name), { recursive: true, dereference: true });
}

function copyContents(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(requirePath(srcDir))) {
    cpSync(join(srcDir, entry), join(destDir, entry), { recursive: true, dereference: true });
  }
}

function stagePackage(pkg: string): void {
  const srcDir = join(rootDir, "packages", pkg);
  const destDir = join(assetsDir, "packages", pkg);
  for (const part of ["package.json", "dist", "src"]) copyInto(join(srcDir, part), destDir, part);
}

function stageTypescript(): void {
  const srcDir = join(rootDir, "node_modules", "typescript");
  const destDir = join(assetsDir, "packages", "typescript");
  copyInto(join(srcDir, "package.json"), destDir, "package.json");
  copyInto(join(srcDir, "lib", "typescript.js"), join(destDir, "lib"), "typescript.js");
}

function stageDyffrContracts(): void {
  // Install layout varies by bun version: isolated puts deps under the
  // package, hoisted installs put them at the root.
  const candidates = [
    join(rootDir, "packages", "client", "node_modules", "@dyffr", "contracts"),
    join(rootDir, "node_modules", "@dyffr", "contracts"),
  ];
  const srcDir = candidates.find((candidate) => existsSync(candidate));
  if (!srcDir) throw new Error(`compile: missing @dyffr/contracts (looked in ${candidates.join(", ")}); run bun install first`);
  const destDir = join(assetsDir, "packages", "dyffr-contracts");
  const parts = ["package.json", "dist", "src"];
  if (parts.every((part) => existsSync(join(srcDir, part)))) {
    for (const part of parts) copyInto(join(srcDir, part), destDir, part);
    return;
  }
  copyContents(srcDir, destDir);
}

function makeWorldReadable(dir: string): void {
  const mode = statSync(dir).mode;
  chmodSync(dir, mode | 0o555);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) makeWorldReadable(fullPath);
    else if (entry.isFile()) {
      const fileMode = statSync(fullPath).mode;
      chmodSync(fullPath, fileMode | 0o444 | ((fileMode & 0o111) !== 0 ? 0o111 : 0));
    }
  }
}

function main(): number {
  mkdirSync(distDir, { recursive: true });
  const outfile = join(distDir, IS_WINDOWS ? "capcli.exe" : "capcli");
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      join(rootDir, "packages", "cli", "src", "bin.wire.ts"),
      join(rootDir, "packages", "cli", "src", "channel.wire.ts"),
      "--compile",
      "--outfile",
      outfile,
    ],
    { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
  );
  if (build.exitCode !== 0) return build.exitCode;
  rmSync(assetsDir, { recursive: true, force: true });
  mkdirSync(join(assetsDir, "packages"), { recursive: true });
  copyContents(join(rootDir, "packages", "surface", "assets"), join(assetsDir, "surface"));
  copyInto(join(rootDir, "packages", "governance", "assets", "ts-lib"), assetsDir, "ts-lib");
  for (const pkg of STAGED_PACKAGES) stagePackage(pkg);
  stageTypescript();
  stageDyffrContracts();
  if (!IS_WINDOWS) makeWorldReadable(assetsDir);
  console.log(`compile: wrote ${outfile} and ${assetsDir}`);
  return 0;
}

process.exit(main());
