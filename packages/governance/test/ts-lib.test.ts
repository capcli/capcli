import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError } from "@capcli/protocol";
import ts from "typescript";
import { bundledTsLibDirAdapter, readTsLibBundleAdapter, resolveTsLibDirAdapter } from "../src/ts-lib-cache.adapter.js";
import { assertTsLibManifestCore, parseTsLibManifestCore } from "../src/ts-lib.core.js";

const tmpRoots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-tslib-${label}-`));
  tmpRoots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

const errorCodeOf = (fn: () => void): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    return err instanceof Error ? err.message : "non-error throw";
  }
  return "no-throw";
};

const copyBundled = (label: string): string => {
  const dest = join(makeDir(label), "ts-lib");
  cpSync(bundledTsLibDirAdapter(), dest, { recursive: true });
  return dest;
};

describe("ts-lib resolution and manifest verification", () => {
  test("cwd-planted typescript is ignored in favor of bundled assets", () => {
    const planted = makeDir("cwd");
    mkdirSync(join(planted, "node_modules", "typescript", "lib"), { recursive: true });
    writeFileSync(join(planted, "node_modules", "typescript", "lib", "lib.d.ts"), "declare const planted: true;");
    const originalCwd = process.cwd();
    process.chdir(planted);
    try {
      expect(resolveTsLibDirAdapter()).toBe(bundledTsLibDirAdapter());
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("bundled manifest verifies against ts.version and file hashes", () => {
    const bundle = readTsLibBundleAdapter(bundledTsLibDirAdapter());
    expect(bundle.manifestText === null).toBe(false);
    const manifest = parseTsLibManifestCore(bundle.manifestText ?? "");
    expect(manifest.version).toBe(ts.version);
    assertTsLibManifestCore(manifest, bundle.fileHashes, ts.version);
    expect(Object.keys(bundle.files).length).toBe(Object.keys(manifest.files).length);
  });

  test("tampered asset fails manifest verification", () => {
    const dir = copyBundled("tamper");
    const libPath = join(dir, "lib.d.ts");
    writeFileSync(libPath, `${readFileSync(libPath, "utf8")}\ndeclare const tampered: true;\n`);
    const bundle = readTsLibBundleAdapter(dir);
    const manifest = parseTsLibManifestCore(bundle.manifestText ?? "");
    expect(errorCodeOf(() => assertTsLibManifestCore(manifest, bundle.fileHashes, ts.version))).toBe("E_SCHEMA_DRIFT");
  });

  test("manifest version mismatch fails verification", () => {
    const dir = copyBundled("version");
    const manifestPath = join(dir, "manifest.json");
    const manifest = parseTsLibManifestCore(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ version: "0.0.0-planted", files: manifest.files }));
    const bundle = readTsLibBundleAdapter(dir);
    const planted = parseTsLibManifestCore(bundle.manifestText ?? "");
    expect(errorCodeOf(() => assertTsLibManifestCore(planted, bundle.fileHashes, ts.version))).toBe("E_SCHEMA_DRIFT");
  });
});
