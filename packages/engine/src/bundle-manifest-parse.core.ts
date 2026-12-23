import {
  DiagCode,
  type JcsObject,
  type JcsValue,
  SHA256_HEX_RE,
  assertClosedKeys,
  cmpLex,
  createCapcliError,
  isArrayOf,
  isPlainObject,
  parseJcs,
  reqNonEmptyStr,
  reqNonNegInt,
  reqPlainObj,
} from "@capcli/protocol";
import type { BundleManifestFile, BundleManifestV2, BundleSigFile } from "./bundle-manifest.types.js";

const BUNDLE_SIG_FILENAME = "bundle.sig.json";
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function sigFailCore(msg: string): never {
  throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `bundle signature: ${msg}`, culprit: "engine" });
}

export function sigContractFailCore(msg: string): never {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle signature: ${msg}`, culprit: "caller" });
}

const assertClosedSigKeysCore = (obj: JcsObject, allowed: readonly string[], label: string): void =>
  assertClosedKeys(obj, allowed, label, sigContractFailCore, "sig");

const reqSigStrCore = (obj: JcsObject, key: string): string => {
  try {
    return reqNonEmptyStr(obj, key);
  } catch {
    return sigContractFailCore(`missing ${key}`);
  }
};

const reqSigSize = (obj: JcsObject, path: string): number => {
  try {
    return reqNonNegInt(obj, "size");
  } catch {
    return sigContractFailCore(`manifest file ${path} size invalid`);
  }
};

const parseManifestFile = (raw: JcsValue | undefined): BundleManifestFile => {
  if (!isPlainObject(raw)) return sigContractFailCore("manifest file entry must be object");
  assertClosedSigKeysCore(raw, ["path", "sha256", "size"], "bundle.sig.json manifest file entry");
  const path = reqSigStrCore(raw, "path");
  const sha256 = reqSigStrCore(raw, "sha256");
  const size = reqSigSize(raw, path);
  if (!SHA256_HEX_RE.test(sha256)) sigContractFailCore(`manifest file ${path} sha256 invalid`);
  if (path.startsWith("/") || path.split("/").includes("..") || path.includes("\\") || path === BUNDLE_SIG_FILENAME) {
    sigContractFailCore(`manifest file path invalid: ${path}`);
  }
  return { path, sha256, size };
};

const parseManifest = (raw: JcsValue | undefined): BundleManifestV2 => {
  let obj: JcsObject;
  try {
    obj = reqPlainObj({ manifest: raw ?? null }, "manifest");
  } catch {
    return sigContractFailCore("manifest must be object");
  }
  assertClosedSigKeysCore(obj, ["version", "bundle_sha256", "registry_sha256", "contracts_sha256", "files"], "bundle.sig.json manifest");
  if (obj["version"] !== 2) sigContractFailCore("manifest version must be 2");
  const bundleSha = reqSigStrCore(obj, "bundle_sha256");
  const registrySha = reqSigStrCore(obj, "registry_sha256");
  const contractsSha = reqSigStrCore(obj, "contracts_sha256");
  for (const [label, sha] of [
    ["bundle_sha256", bundleSha],
    ["registry_sha256", registrySha],
    ["contracts_sha256", contractsSha],
  ] as const) {
    if (!SHA256_HEX_RE.test(sha)) sigContractFailCore(`manifest ${label} invalid`);
  }
  const rawFiles = obj["files"];
  if (!isArrayOf(rawFiles)) return sigContractFailCore("manifest files must be array");
  const files = rawFiles.map(parseManifestFile);
  const paths = files.map((f) => f.path);
  if (new Set(paths).size !== paths.length) sigContractFailCore("manifest files contain duplicate paths");
  const sorted = [...paths].sort(cmpLex);
  if (paths.some((path, i) => path !== sorted[i])) sigContractFailCore("manifest files must be sorted by path");
  return { version: 2, bundle_sha256: bundleSha, registry_sha256: registrySha, contracts_sha256: contractsSha, files };
};

export function parseBundleSigFileCore(text: string): BundleSigFile {
  let raw: JcsValue;
  try {
    raw = parseJcs(text);
  } catch {
    return sigContractFailCore("bundle.sig.json is not valid JSON");
  }
  if (!isPlainObject(raw)) return sigContractFailCore("bundle.sig.json must be object");
  assertClosedSigKeysCore(raw, ["version", "manifest", "signature", "public_key"], "bundle.sig.json");
  if (raw["version"] !== 2) sigContractFailCore("bundle.sig.json version must be 2; unsigned or v1 bundles are rejected");
  const signature = reqSigStrCore(raw, "signature");
  const publicKey = reqSigStrCore(raw, "public_key");
  if (!BASE64_RE.test(signature) || !BASE64_RE.test(publicKey)) sigContractFailCore("signature/public_key must be base64");
  return { version: 2, manifest: parseManifest(raw["manifest"]), signature, public_key: publicKey };
}
