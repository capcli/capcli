import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT_DIR, listPackageNames, makeTempDir, normalizeModes, removeTree } from "./shared.wire.js";

export function packPackage(rootDir: string, pkg: string, destDir: string): string {
  const pkgDir = join(rootDir, "packages", pkg);
  const staging = makeTempDir(`capcli-pack-${pkg}-`);
  try {
    for (const part of ["package.json", "dist", "src", "assets"]) {
      const src = join(pkgDir, part);
      if (existsSync(src)) cpSync(src, join(staging, part), { recursive: true, dereference: true });
    }
    normalizeModes(staging);
    mkdirSync(destDir, { recursive: true });
    const proc = Bun.spawnSync([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", destDir], {
      cwd: staging,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${proc.stdout.toString()}${proc.stderr.toString()}`;
    if (proc.exitCode !== 0) throw new Error(`pack ${pkg}: ${out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) throw new Error(`pack ${pkg}: no tarball produced: ${out}`);
    return join(destDir, tgz);
  } finally {
    removeTree(staging);
  }
}

function main(): number {
  const rootDir = ROOT_DIR;
  const outIdx = process.argv.indexOf("--out");
  const destDir = resolve(rootDir, outIdx >= 0 ? (process.argv[outIdx + 1] ?? "dist/tarballs") : "dist/tarballs");
  const build = Bun.spawnSync([process.execPath, "run", "scripts/build-packages.wire.ts"], {
    cwd: rootDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) return build.exitCode;
  removeTree(destDir);
  mkdirSync(destDir, { recursive: true });
  for (const pkg of listPackageNames(rootDir)) console.log(packPackage(rootDir, pkg, destDir));
  return 0;
}

if (import.meta.main) process.exit(main());
