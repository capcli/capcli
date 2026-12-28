import { describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import { DiagCode, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/protocol";
import { generateEd25519KeyPairSync, sha256Bytes, signEd25519Sync } from "@capcli/runtime";
import { parseBundleSigFileCore } from "../src/bundle-manifest-parse.core.js";
import { assertBundleManifestMatchesCore, buildBundleManifestCore, buildBundleManifestFromFilesCore } from "../src/bundle-manifest.core.js";
import type { BundleManifestV2 } from "../src/bundle-manifest.types.js";

const enc = new TextEncoder();
const BUNDLE_SHA = "a".repeat(64);
const pair = generateEd25519KeyPairSync();

const baseFiles = (): Record<string, Uint8Array> => ({
  "registry.json": enc.encode('{"cells":{}}'),
  "contracts.d.ts": enc.encode("export type X = 1;\n"),
  "vault_refs.json": enc.encode("[]"),
  "cells/order.js": enc.encode("export const order = 1;\n"),
  "views/v_signals.sql": enc.encode("SELECT id FROM signals\n"),
});

const manifestOf = (files: Record<string, Uint8Array>): BundleManifestV2 =>
  buildBundleManifestFromFilesCore({ bundleSha256: BUNDLE_SHA, files }, sha256Bytes);

const sigTextOf = (manifest: BundleManifestV2, publicKey = pair.publicKeyBase64): string =>
  canonicalizeJcs({
    version: 2,
    manifest,
    signature: signEd25519Sync(pair.privateKeyPem, canonicalizeJcs(manifest)),
    public_key: publicKey,
  });

const errorCode = (fn: () => void): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    const diagnostic: object | undefined = err instanceof Error ? Object.getOwnPropertyDescriptor(err, "diagnostic")?.value : undefined;
    return typeof diagnostic === "object" && diagnostic !== null
      ? String(Object.getOwnPropertyDescriptor(diagnostic, "code")?.value ?? "UNKNOWN")
      : "RAW";
  }
};

describe("pure bundle manifest build/compare/parse", () => {
  test("build from files binds registry/contracts hashes and sorted entries", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    expect(manifest.registry_sha256).toBe(sha256Bytes(files["registry.json"] ?? enc.encode("")));
    expect(manifest.contracts_sha256).toBe(sha256Bytes(files["contracts.d.ts"] ?? enc.encode("")));
    expect(manifest.files.map((f) => f.path)).toEqual([...manifest.files.map((f) => f.path)].sort());
    expect(() => assertBundleManifestMatchesCore(manifest, manifestOf(files))).not.toThrow();
    const parsed = parseBundleSigFileCore(sigTextOf(manifest));
    expect(parsed.manifest).toEqual(manifest);
    expect(parsed.public_key).toBe(pair.publicKeyBase64);
  });

  test("win32 backslash file keys normalize to POSIX manifest paths", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    const root = win32.join("D:\\state", "public", "bundles", BUNDLE_SHA);
    const hydrated: Record<string, Uint8Array> = {};
    for (const [path, bytes] of Object.entries(files)) {
      const filePath = win32.join(root, ...path.split("/"));
      hydrated[filePath.slice(root.length + 1)] = bytes;
    }
    expect(Object.keys(hydrated)).toContain("cells\\order.js");
    const actual = manifestOf(hydrated);
    expect(actual.files.map((f) => f.path)).toEqual(manifest.files.map((f) => f.path));
    expect(actual.files.some((f) => f.path.includes("\\"))).toBe(false);
    expect(() => assertBundleManifestMatchesCore(manifest, actual)).not.toThrow();
    const backslashManifest: BundleManifestV2 = {
      ...manifest,
      files: manifest.files.map((f) => ({ ...f, path: f.path.replaceAll("/", "\\") })),
    };
    expect(() => assertBundleManifestMatchesCore(manifest, backslashManifest)).not.toThrow();
    expect(errorCode(() => manifestOf({ ...files, "cells\\order.js": enc.encode("dup") }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCode(() => manifestOf({ ...files, "cells\\..\\evil.js": enc.encode("evil") }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("tampered cell, view, registry, contracts, and vault_refs rejected by compare", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    for (const path of ["cells/order.js", "views/v_signals.sql", "registry.json", "contracts.d.ts", "vault_refs.json"]) {
      const tampered = { ...files, [path]: enc.encode("tampered") };
      expect(`${path}:${errorCode(() => assertBundleManifestMatchesCore(manifest, manifestOf(tampered)))}`).not.toBe(`${path}:NO_ERROR`);
    }
  });

  test("extra unsigned file and missing signed file rejected by compare", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    expect(errorCode(() => assertBundleManifestMatchesCore(manifest, manifestOf({ ...files, "cells/evil.js": enc.encode("evil") })))).toBe(
      DiagCode.E_SCHEMA_DRIFT,
    );
    const { "cells/order.js": _dropped, ...missing } = files;
    expect(errorCode(() => assertBundleManifestMatchesCore(manifest, manifestOf(missing)))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("missing required files rejected at build; manifest without vault_refs rejected at compare", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    const stripped: BundleManifestV2 = { ...manifest, files: manifest.files.filter((f) => f.path !== "vault_refs.json") };
    expect(errorCode(() => assertBundleManifestMatchesCore(stripped, manifest))).toBe(DiagCode.E_SCHEMA_DRIFT);
    for (const required of ["registry.json", "contracts.d.ts", "vault_refs.json"]) {
      const { [required]: _dropped, ...rest } = files;
      expect(`${required}:${errorCode(() => manifestOf(rest))}`).toBe(`${required}:${DiagCode.E_CONTRACT_VIOLATION}`);
    }
    const lowLevel = buildBundleManifestCore(
      BUNDLE_SHA,
      files["registry.json"] ?? enc.encode(""),
      files["contracts.d.ts"] ?? enc.encode(""),
      files,
      sha256Bytes,
    );
    expect(lowLevel).toEqual(manifest);
  });

  test("closed schema: extra fields at top, manifest, and file entry rejected at parse", () => {
    const sig = parseJcs(sigTextOf(manifestOf(baseFiles())));
    if (!isJcsObject(sig)) throw new Error("sig fixture");
    const manifest = sig["manifest"];
    if (!isJcsObject(manifest)) throw new Error("manifest fixture");
    const entries = manifest["files"];
    if (!Array.isArray(entries)) throw new Error("files fixture");
    const variants = [
      canonicalizeJcs({ ...sig, evil: 1 }),
      canonicalizeJcs({ ...sig, manifest: { ...manifest, evil: 1 } }),
      canonicalizeJcs({
        ...sig,
        manifest: { ...manifest, files: entries.map((f, i) => (i === 0 && isJcsObject(f) ? { ...f, evil: 1 } : f)) },
      }),
    ];
    for (const variant of variants) expect(errorCode(() => parseBundleSigFileCore(variant))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("unsorted, duplicate, traversal, and non-hex manifest entries rejected at parse", () => {
    const manifest = manifestOf(baseFiles());
    const unsorted: BundleManifestV2 = { ...manifest, files: [...manifest.files].reverse() };
    expect(errorCode(() => parseBundleSigFileCore(sigTextOf(unsorted)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const first = manifest.files[0];
    if (first === undefined) throw new Error("manifest fixture");
    const duplicate: BundleManifestV2 = { ...manifest, files: [...manifest.files, first] };
    expect(errorCode(() => parseBundleSigFileCore(sigTextOf(duplicate)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    for (const path of ["../evil.js", "/abs.js", "cells\\evil.js", "bundle.sig.json"]) {
      const evil: BundleManifestV2 = {
        ...manifest,
        files: [...manifest.files, { path, sha256: "b".repeat(64), size: 1 }].sort((a, b) => (a.path < b.path ? -1 : 1)),
      };
      expect(`${path}:${errorCode(() => parseBundleSigFileCore(sigTextOf(evil)))}`).toBe(`${path}:E_CONTRACT_VIOLATION`);
    }
    const badSha: BundleManifestV2 = { ...manifest, registry_sha256: "XYZ" };
    expect(errorCode(() => parseBundleSigFileCore(sigTextOf(badSha)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("PEM public_key in sig file rejected; base64 signer form required", () => {
    const sigText = sigTextOf(manifestOf(baseFiles()), pair.publicKeyPem);
    expect(errorCode(() => parseBundleSigFileCore(sigText))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});
