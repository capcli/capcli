import { type BundleRow, DiagCode, type RuntimeEnv, createCapcliError } from "@capcli/protocol";
import { writeAtomicBytes } from "@capcli/runtime";
import { unpackBundleZst } from "./bundle-archive.wire.js";
import { readInstanceConfig, readInstanceFileConfig } from "./instance-sync.wire.js";
import { readAppliedBundle } from "./store-meta.repo.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";

export interface HydratedBundleVerificationInput {
  readonly bundle: BundleRow;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly storedEnv: RuntimeEnv | undefined;
  readonly fileEnv: RuntimeEnv | undefined;
  readonly stateDir: string;
}

/**
 * Governance-owned trust verification (signing keys, pinned anchor, unsigned
 * policy). Engine guarantees it runs before any hydrated file is written.
 */
export type HydratedBundleVerifier = (input: HydratedBundleVerificationInput) => void;

export function hydrateBundleArtifacts(store: EngineStore, bundleSha: string, destDir: string, verify: HydratedBundleVerifier): string {
  const bundle = readAppliedBundle(store, bundleSha);
  if (bundle === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `bundle ${bundleSha} not found in capcli.db`, culprit: "engine" });
  const unpacked = unpackBundleZst(bundle.artifacts_zst, destDir);
  const stateDir = deriveStateDirFromDbPathCore(store.dbPath);
  let storedEnv: RuntimeEnv | undefined;
  try {
    storedEnv = readInstanceConfig(store).env;
  } catch {
    storedEnv = undefined;
  }
  const fileEnv = readInstanceFileConfig(stateDir)?.env;
  verify({
    bundle,
    files: new Map(unpacked.files.map((f) => [f.filePath.slice(unpacked.root.length + 1), f.bytes])),
    storedEnv,
    fileEnv,
    stateDir,
  });
  for (const file of unpacked.files) writeAtomicBytes(file.filePath, file.bytes, { mode: 0o600 });
  return unpacked.root;
}
