import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { assertManifestHashesCore, parseManifestAnchorCore } from "@capcli/protocol";
import { verifyAnchoredDirectory } from "@capcli/runtime";
import ts from "typescript";
import { resolveInstalledPkgRootAdapter } from "../src/staging.adapter.js";
import { TS_LIB_MANIFEST_SHA256 } from "../src/ts-lib-anchor.core.js";
import { bundledTsLibDirAdapter, readTsLibBundleAdapter, resolveTsLibDirAdapter } from "../src/ts-lib-cache.adapter.js";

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
    const manifest = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(manifest.version).toBe(ts.version);
    assertManifestHashesCore(manifest, bundle.fileHashes, ts.version);
    expect(Object.keys(bundle.files).length).toBe(Object.keys(manifest.files).length);
  });

  test("tampered asset fails manifest verification", () => {
    const dir = copyBundled("tamper");
    const libPath = join(dir, "lib.d.ts");
    writeFileSync(libPath, `${readFileSync(libPath, "utf8")}\ndeclare const tampered: true;\n`);
    const bundle = readTsLibBundleAdapter(dir);
    const manifest = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(errorCodeOf(() => assertManifestHashesCore(manifest, bundle.fileHashes, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("manifest version mismatch fails verification", () => {
    const dir = copyBundled("version");
    const manifestPath = join(dir, "manifest.json");
    const manifest = parseManifestAnchorCore(readFileSync(manifestPath, "utf8"), { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    writeFileSync(manifestPath, JSON.stringify({ version: "0.0.0-planted", files: manifest.files }));
    const bundle = readTsLibBundleAdapter(dir);
    const planted = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(errorCodeOf(() => assertManifestHashesCore(planted, bundle.fileHashes, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("installed package root resolution lands on package.json, not lib/", () => {
    const tsRoot = resolveInstalledPkgRootAdapter("typescript");
    expect(tsRoot === null).toBe(false);
    expect(existsSync(join(tsRoot ?? "", "package.json"))).toBe(true);
    expect(existsSync(join(tsRoot ?? "", "lib", "typescript.js"))).toBe(true);
    expect((tsRoot ?? "").endsWith("/lib")).toBe(false);
    const sdkRoot = resolveInstalledPkgRootAdapter("@capcli/sdk");
    expect(existsSync(join(sdkRoot ?? "", "package.json"))).toBe(true);
  });

  test("co-tampered file and manifest fail the embedded anchor", () => {
    const dir = copyBundled("co-tamper");
    const libPath = join(dir, "lib.d.ts");
    const tampered = `${readFileSync(libPath, "utf8")}\ndeclare const tampered: true;\n`;
    writeFileSync(libPath, tampered);
    const manifest = parseManifestAnchorCore(readFileSync(join(dir, "manifest.json"), "utf8"), {
      label: "ts-lib",
      filePattern: /^lib.*\.d\.ts$/,
    });
    const files = { ...manifest.files, "lib.d.ts": createHash("sha256").update(tampered).digest("hex") };
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({ version: manifest.version, files }, null, 2)}\n`);
    const bundle = readTsLibBundleAdapter(dir);
    assertManifestHashesCore(
      parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ }),
      bundle.fileHashes,
      ts.version,
    );
    expect(errorCodeOf(() => verifyAnchoredDirectory(dir, TS_LIB_MANIFEST_SHA256, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("bundled manifest matches the embedded anchor", () => {
    expect(Object.keys(verifyAnchoredDirectory(bundledTsLibDirAdapter(), TS_LIB_MANIFEST_SHA256, ts.version)).length).toBeGreaterThan(0);
  });
});
