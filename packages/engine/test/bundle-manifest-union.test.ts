import { describe, expect, test } from "bun:test";
import { DiagCode, canonicalizeJcs, isPlainObject, parseJcs } from "@capcli/protocol";
import { sha256Bytes } from "@capcli/runtime";
import {
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  signEd25519Sync,
  verifyEd25519Sync,
} from "@capcli/runtime";
import {
  buildBundleManifestCore,
  bundleManifestJcsCore,
  encodeBundleSigFileCore,
  signBundleFilesCore,
  verifyBundleFilesCore,
} from "../src/bundle-manifest.core.js";
import type { BundleManifestV2, BundleTrustDeps } from "../src/bundle-manifest.types.js";

const enc = new TextEncoder();
const BUNDLE_SHA = "a".repeat(64);
const pair = generateEd25519KeyPairSync();
const otherPair = generateEd25519KeyPairSync();

const baseFiles = (): Record<string, Uint8Array> => ({
  "registry.json": enc.encode('{"cells":{}}'),
  "contracts.d.ts": enc.encode("export type X = 1;\n"),
  "vault_refs.json": enc.encode("[]"),
  "cells/order.js": enc.encode("export const order = 1;\n"),
  "views/v_signals.sql": enc.encode("SELECT id FROM signals\n"),
});

const deps = (overrides: Partial<BundleTrustDeps> = {}): BundleTrustDeps => ({
  sha256Bytes,
  sign: signEd25519Sync,
  verify: verifyEd25519Sync,
  derivePublicKey: (pem) => deriveEd25519PublicKeySync(pem).publicKeyBase64,
  normalizePublicKey: normalizeEd25519PublicKeySync,
  generateKeyPair: generateEd25519KeyPairSync,
  readKey: () => pair.privateKeyPem,
  writeKey: () => undefined,
  assertKeyMode: () => undefined,
  audit: () => undefined,
  pinnedPublicKey: undefined,
  signingKeyPath: undefined,
  allowUnsigned: false,
  ...overrides,
});

const sign = (files: Record<string, Uint8Array>): string =>
  signBundleFilesCore({ bundleSha256: BUNDLE_SHA, files, localKeyPath: "/state/private/keys/bundle-signing.key" }, deps());

const verify = (
  files: Record<string, Uint8Array>,
  sigText: string | null,
  overrides: Partial<BundleTrustDeps> = {},
): { unsigned: boolean } =>
  verifyBundleFilesCore(
    { bundleSha256: BUNDLE_SHA, files, localKeyPath: "/state/private/keys/bundle-signing.key", sigText },
    deps(overrides),
  );

const resignManifest = (manifest: BundleManifestV2, publicKey = pair.publicKeyBase64, privateKeyPem = pair.privateKeyPem): string =>
  encodeBundleSigFileCore({
    version: 2,
    manifest,
    signature: signEd25519Sync(privateKeyPem, bundleManifestJcsCore(manifest)),
    public_key: publicKey,
  });

const manifestOf = (files: Record<string, Uint8Array>): BundleManifestV2 =>
  buildBundleManifestCore(
    BUNDLE_SHA,
    files["registry.json"] ?? enc.encode(""),
    files["contracts.d.ts"] ?? enc.encode(""),
    files,
    sha256Bytes,
  );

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

describe("single bundle manifest verifier union", () => {
  test("valid signed bundle accepted", () => {
    const files = baseFiles();
    expect(verify(files, sign(files))).toEqual({ unsigned: false });
  });

  test("tampered cell, view, registry, contracts, and vault_refs rejected", () => {
    for (const path of ["cells/order.js", "views/v_signals.sql", "registry.json", "contracts.d.ts", "vault_refs.json"]) {
      const files = baseFiles();
      const sigText = sign(files);
      const tampered = { ...files, [path]: enc.encode("tampered") };
      expect(`${path}:${errorCode(() => verify(tampered, sigText))}`).not.toBe(`${path}:NO_ERROR`);
    }
  });

  test("extra unsigned file and missing signed file rejected", () => {
    const files = baseFiles();
    const sigText = sign(files);
    expect(errorCode(() => verify({ ...files, "cells/evil.js": enc.encode("evil") }, sigText))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const { "cells/order.js": _dropped, ...missing } = files;
    expect(errorCode(() => verify(missing, sigText))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("manifest without vault_refs rejected even when validly signed", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    const stripped: BundleManifestV2 = { ...manifest, files: manifest.files.filter((f) => f.path !== "vault_refs.json") };
    expect(errorCode(() => verify(files, resignManifest(stripped)))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const { "vault_refs.json": _dropped, ...noVault } = files;
    expect(errorCode(() => verify(noVault, resignManifest(manifestOf(noVault))))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCode(() => sign(noVault))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("wrong key and unpinned signer rejected", () => {
    const files = baseFiles();
    const sigText = sign(files);
    expect(errorCode(() => verify(files, sigText, { pinnedPublicKey: otherPair.publicKeyBase64 }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const foreign = resignManifest(manifestOf(files), otherPair.publicKeyBase64, otherPair.privateKeyPem);
    expect(errorCode(() => verify(files, foreign))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("closed schema: extra fields at top, manifest, and file entry rejected", () => {
    const files = baseFiles();
    const sig = parseJcs(sign(files));
    if (!isPlainObject(sig)) throw new Error("sig fixture");
    const manifest = sig["manifest"];
    if (!isPlainObject(manifest)) throw new Error("manifest fixture");
    const entries = manifest["files"];
    if (!Array.isArray(entries)) throw new Error("files fixture");
    const variants = [
      canonicalizeJcs({ ...sig, evil: 1 }),
      canonicalizeJcs({ ...sig, manifest: { ...manifest, evil: 1 } }),
      canonicalizeJcs({
        ...sig,
        manifest: { ...manifest, files: entries.map((f, i) => (i === 0 && isPlainObject(f) ? { ...f, evil: 1 } : f)) },
      }),
    ];
    for (const variant of variants) expect(errorCode(() => verify(files, variant))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("unsorted, duplicate, traversal, and non-hex manifest entries rejected when validly signed", () => {
    const files = baseFiles();
    const manifest = manifestOf(files);
    const unsorted: BundleManifestV2 = { ...manifest, files: [...manifest.files].reverse() };
    expect(errorCode(() => verify(files, resignManifest(unsorted)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const first = manifest.files[0];
    if (first === undefined) throw new Error("manifest fixture");
    const duplicate: BundleManifestV2 = { ...manifest, files: [...manifest.files, first] };
    expect(errorCode(() => verify(files, resignManifest(duplicate)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    for (const path of ["../evil.js", "/abs.js", "cells\\evil.js", "bundle.sig.json"]) {
      const evil: BundleManifestV2 = {
        ...manifest,
        files: [...manifest.files, { path, sha256: "b".repeat(64), size: 1 }].sort((a, b) => (a.path < b.path ? -1 : 1)),
      };
      expect(`${path}:${errorCode(() => verify(files, resignManifest(evil)))}`).toBe(`${path}:E_CONTRACT_VIOLATION`);
    }
    const badSha: BundleManifestV2 = { ...manifest, registry_sha256: "XYZ" };
    expect(errorCode(() => verify(files, resignManifest(badSha)))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("PEM public_key in sig file rejected; base64 signer form required", () => {
    const files = baseFiles();
    const sigText = resignManifest(manifestOf(files), pair.publicKeyPem);
    expect(errorCode(() => verify(files, sigText))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });

  test("unsigned rejected by default and in prod, legacy accepted only with opt-in outside prod", () => {
    const files = baseFiles();
    expect(errorCode(() => verify(files, null))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCode(() => verify(files, null, { allowUnsigned: true, runtimeEnv: "prod" }))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(verify(files, null, { allowUnsigned: true, runtimeEnv: "dev" })).toEqual({ unsigned: true });
    expect(verify(files, null, { allowUnsigned: true, unsignedContext: "hydrate" })).toEqual({ unsigned: true });
  });

  test("expected registry/contracts hashes bind manifest to stored bundle row", () => {
    const files = baseFiles();
    const sigText = sign(files);
    const input = {
      bundleSha256: BUNDLE_SHA,
      files,
      localKeyPath: "/state/private/keys/bundle-signing.key",
      sigText,
      expectedRegistrySha256: sha256Bytes(enc.encode('{"cells":{"other":{}}}')),
    };
    expect(errorCode(() => verifyBundleFilesCore(input, deps()))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });
});
