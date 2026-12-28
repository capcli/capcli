import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { PURE_PACKAGE_DIRS, type PackageContext } from "./types.core.js";

export function resolvePackageContext(rootDir: string, filePath: string): PackageContext | null {
  const rel = relative(rootDir, filePath).replaceAll("\\", "/");
  const [group, pkgDir] = rel.split("/");
  if (group === "packages" && pkgDir !== undefined) {
    return {
      key: `@capcli/${pkgDir}`,
      dirPrefix: `packages/${pkgDir}`,
      root: resolve(rootDir, "packages", pkgDir),
      isPure: PURE_PACKAGE_DIRS.has(pkgDir),
    };
  }
  if (group === "extensions" && pkgDir !== undefined) {
    return {
      key: pkgDir,
      dirPrefix: `extensions/${pkgDir}`,
      root: resolve(rootDir, "extensions", pkgDir),
      isPure: false,
    };
  }
  return null;
}

export function resolveLocalTarget(rootDir: string, fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const nodeNextBase = base.endsWith(".js") ? base.slice(0, -3) : base;
  for (const candidate of [
    base,
    nodeNextBase,
    `${nodeNextBase}.ts`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.d.ts`,
    `${base}.js`,
    `${nodeNextBase}/index.ts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (existsSync(candidate)) return relative(rootDir, candidate).replaceAll("\\", "/");
  }
  return null;
}
