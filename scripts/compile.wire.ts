import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { IS_WINDOWS, ROOT_DIR, copyTree, listPackageNames, packageBuildOrder, removeTree, walkEntries } from "./shared.wire.js";

const rootDir = ROOT_DIR;
const distDir = join(rootDir, "dist");
const assetsDir = join(distDir, "assets");
const UNSTAGED_PACKAGES: ReadonlySet<string> = new Set(["cli", "surface"]);
const STAGED_PACKAGES: readonly string[] = packageBuildOrder(rootDir).filter(
  (pkg) => listPackageNames(rootDir).includes(pkg) && !UNSTAGED_PACKAGES.has(pkg),
);

function requirePath(path: string): string {
  if (!existsSync(path)) throw new Error(`compile: missing ${path}; run bun run build first`);
  return path;
}

function copyInto(src: string, destDir: string, name: string): void {
  mkdirSync(destDir, { recursive: true });
  copyTree(requirePath(src), join(destDir, name));
}

function copyContents(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(requirePath(srcDir))) {
    copyTree(join(srcDir, entry), join(destDir, entry));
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
  chmodSync(dir, statSync(dir).mode | 0o555);
  walkEntries(dir, (fullPath, isDirectory) => {
    const mode = statSync(fullPath).mode;
    chmodSync(fullPath, isDirectory ? mode | 0o555 : mode | 0o444 | ((mode & 0o111) !== 0 ? 0o111 : 0));
  });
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
  removeTree(assetsDir);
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
