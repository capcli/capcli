import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { assertManifestHashesCore, parseManifestAnchorCore } from "@capcli/protocol";
import { verifyAnchoredDirectory } from "@capcli/runtime";
import ts from "typescript";
import { resolveInstalledPkgRoot } from "../src/staging.wire.js";
import { TS_LIB_MANIFEST_SHA256 } from "../src/ts-lib-anchor.core.js";
import { bundledTsLibDir, readTsLibBundle, resolveTsLibDir } from "../src/ts-lib-cache.wire.js";

const tmpRoots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-tslib-${label}-`));
  tmpRoots.push(dir);
  return dir;
};
// Assets are build-generated and gitignored; without them every test here
// would fail with a bare ENOENT that names no remedy.
beforeAll(() => {
  if (!existsSync(join(bundledTsLibDir(), "manifest.json")))
    throw new Error(
      `bundled ts-lib assets missing at ${bundledTsLibDir()}; run \`bun run build\` from the repo root, then re-run the tests`,
    );
});

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  cpSync(bundledTsLibDir(), dest, { recursive: true });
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
      expect(resolveTsLibDir()).toBe(bundledTsLibDir());
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("bundled manifest verifies against ts.version and file hashes", () => {
    const bundle = readTsLibBundle(bundledTsLibDir());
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
    const bundle = readTsLibBundle(dir);
    const manifest = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(errorCodeOf(() => assertManifestHashesCore(manifest, bundle.fileHashes, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("manifest version mismatch fails verification", () => {
    const dir = copyBundled("version");
    const manifestPath = join(dir, "manifest.json");
    const manifest = parseManifestAnchorCore(readFileSync(manifestPath, "utf8"), { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    writeFileSync(manifestPath, JSON.stringify({ version: "0.0.0-planted", files: manifest.files }));
    const bundle = readTsLibBundle(dir);
    const planted = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(errorCodeOf(() => assertManifestHashesCore(planted, bundle.fileHashes, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("installed package root resolution lands on package.json, not lib/", () => {
    const tsRoot = resolveInstalledPkgRoot("typescript");
    expect(tsRoot === null).toBe(false);
    expect(existsSync(join(tsRoot ?? "", "package.json"))).toBe(true);
    expect(existsSync(join(tsRoot ?? "", "lib", "typescript.js"))).toBe(true);
    expect(/[\\/]lib$/.test(tsRoot ?? "")).toBe(false);
    const sdkRoot = resolveInstalledPkgRoot("@capcli/sdk");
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
    const bundle = readTsLibBundle(dir);
    assertManifestHashesCore(
      parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ }),
      bundle.fileHashes,
      ts.version,
    );
    expect(errorCodeOf(() => verifyAnchoredDirectory(dir, TS_LIB_MANIFEST_SHA256, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("missing ts-lib assets fail typed, naming the bun run build remedy", () => {
    const missing = join(makeDir("missing"), "ts-lib");
    let remedy = "";
    try {
      readTsLibBundle(missing);
    } catch (err) {
      remedy = err instanceof CapcliDomainError ? err.diagnostic.remedy : String(err);
    }
    expect(remedy).toContain("bun run build");
    expect(remedy).toContain(missing);
  });

  test("CRLF-converted asset hashes byte-exact and fails manifest verification", () => {
    const dir = copyBundled("crlf");
    const libPath = join(dir, "lib.d.ts");
    writeFileSync(libPath, readFileSync(libPath, "utf8").replaceAll("\n", "\r\n"));
    const bundle = readTsLibBundle(dir);
    const manifest = parseManifestAnchorCore(bundle.manifestText ?? "", { label: "ts-lib", filePattern: /^lib.*\.d\.ts$/ });
    expect(bundle.fileHashes["lib.d.ts"]).not.toBe(manifest.files["lib.d.ts"]);
    expect(errorCodeOf(() => assertManifestHashesCore(manifest, bundle.fileHashes, ts.version))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("bundled manifest matches the embedded anchor", () => {
    expect(Object.keys(verifyAnchoredDirectory(bundledTsLibDir(), TS_LIB_MANIFEST_SHA256, ts.version)).length).toBeGreaterThan(0);
  });
});
