import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT_DIR, copyTree, listPackageNames, makeTempDir, normalizeModes, removeTree, runSync } from "./shared.wire.js";

export function packPackage(rootDir: string, pkg: string, destDir: string): string {
  const pkgDir = join(rootDir, "packages", pkg);
  const staging = makeTempDir(`capcli-pack-${pkg}-`);
  try {
    for (const part of ["package.json", "dist", "src", "assets"]) {
      const src = join(pkgDir, part);
      if (existsSync(src)) copyTree(src, join(staging, part));
    }
    normalizeModes(staging);
    mkdirSync(destDir, { recursive: true });
    const proc = runSync([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", destDir], staging);
    if (proc.code !== 0) throw new Error(`pack ${pkg}: ${proc.out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) throw new Error(`pack ${pkg}: no tarball produced: ${proc.out}`);
    return join(destDir, tgz);
  } finally {
    removeTree(staging);
  }
}

function main(): number {
  const rootDir = ROOT_DIR;
  const outIdx = process.argv.indexOf("--out");
  const destDir = resolve(rootDir, outIdx >= 0 ? (process.argv[outIdx + 1] ?? "dist/tarballs") : "dist/tarballs");
  const build = runSync([process.execPath, "run", "scripts/build-packages.wire.ts"], rootDir, undefined, true);
  if (build.stdout) process.stdout.write(build.stdout);
  if (build.stderr) process.stderr.write(build.stderr);
  if (build.code !== 0) return build.code;
  removeTree(destDir);
  mkdirSync(destDir, { recursive: true });
  for (const pkg of listPackageNames(rootDir)) console.log(packPackage(rootDir, pkg, destDir));
  return 0;
}

if (import.meta.main) process.exit(main());
