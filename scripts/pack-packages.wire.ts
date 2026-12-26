import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function normalizePackModes(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) normalizePackModes(fullPath);
    else if (entry.isFile())
      chmodSync(
        fullPath,
        entry.name === "bin.wire.js" ||
          entry.name === "bin.wire.ts" ||
          entry.name === "remote-bin.wire.js" ||
          entry.name === "remote-bin.wire.ts"
          ? 0o755
          : 0o644,
      );
  }
}

export function packPackage(rootDir: string, pkg: string, destDir: string): string {
  const pkgDir = join(rootDir, "packages", pkg);
  const staging = mkdtempSync(join(tmpdir(), `capcli-pack-${pkg}-`));
  try {
    for (const part of ["package.json", "dist", "src", "assets"]) {
      const src = join(pkgDir, part);
      if (existsSync(src)) cpSync(src, join(staging, part), { recursive: true, dereference: true });
    }
    normalizePackModes(staging);
    mkdirSync(destDir, { recursive: true });
    const proc = Bun.spawnSync(["bun", "pm", "pack", "--destination", destDir], { cwd: staging, stdout: "pipe", stderr: "pipe" });
    const out = `${proc.stdout.toString()}${proc.stderr.toString()}`;
    if (proc.exitCode !== 0) throw new Error(`pack ${pkg}: ${out}`);
    const tgz = readdirSync(destDir).find((f) => f.startsWith(`capcli-${pkg}-`) && f.endsWith(".tgz"));
    if (tgz === undefined) throw new Error(`pack ${pkg}: no tarball produced: ${out}`);
    return join(destDir, tgz);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function packageNames(rootDir: string): string[] {
  return readdirSync(join(rootDir, "packages"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(rootDir, "packages", e.name, "package.json")))
    .map((e) => e.name)
    .sort();
}

function main(): number {
  const rootDir = resolve(import.meta.dir, "..");
  const outIdx = process.argv.indexOf("--out");
  const destDir = resolve(rootDir, outIdx >= 0 ? (process.argv[outIdx + 1] ?? "dist/tarballs") : "dist/tarballs");
  const build = Bun.spawnSync(["bun", "run", "scripts/build-packages.wire.ts"], { cwd: rootDir, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) return build.exitCode;
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  for (const pkg of packageNames(rootDir)) console.log(packPackage(rootDir, pkg, destDir));
  return 0;
}

if (import.meta.main) process.exit(main());
