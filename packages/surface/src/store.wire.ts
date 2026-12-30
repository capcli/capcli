import type { EngineStore } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { hydrateBundleArtifacts, readEngineScopedCounts, withEngineDb } from "@capcli/engine";
import { listPendingApplies, resolveBundleTrust, verifyBundleFiles } from "@capcli/governance";
import type { AttentionSnapshot, QueuedApplyRow, RuntimeEnv } from "@capcli/protocol";
import {
  DiagCode,
  canonicalizeJcs,
  cmpLex,
  createCapcliError,
  decodeUtf8,
  isArrayOf,
  isJcsObject,
  objectValues,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { AWAITING_APPROVAL } from "./caps-projection.core.js";
import { projectAttentionSnapshot } from "./metrics.core.js";

export function openExistingSurfaceStore(input: {
  readonly storePath: string;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly mustExist?: boolean | undefined;
  readonly requestedEnv?: RuntimeEnv | undefined;
}): EngineStore {
  return openEngineStore({
    dbPath: input.storePath,
    ...(input.mustExist !== undefined ? { mustExist: input.mustExist } : {}),
    policy: {
      kind: "existing",
      workspaceDir: input.workspaceDir,
      stateDir: input.stateDir,
      ...(input.requestedEnv !== undefined ? { requestedEnv: input.requestedEnv } : {}),
    },
  });
}

export function openReadonlySurfaceStore(input: {
  readonly storePath: string;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly allowDrift?: boolean | undefined;
}): EngineStore {
  return openEngineStore({
    dbPath: input.storePath,
    mustExist: true,
    policy: {
      kind: "readonly",
      workspaceDir: input.workspaceDir,
      stateDir: input.stateDir,
      ...(input.allowDrift !== undefined ? { allowDrift: input.allowDrift } : {}),
    },
  });
}

export function listPendingAppliesForSurface(store: EngineStore): readonly QueuedApplyRow[] {
  return withEngineDb(store, "ro", (db) => listPendingApplies(db, "pending"));
}

export function readAttentionForSurface(store: EngineStore, scopeKey: string): AttentionSnapshot {
  return projectAttentionSnapshot(readEngineScopedCounts(store, scopeKey, AWAITING_APPROVAL));
}

const RESERVED_BUNDLE_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json", "bundle.sig.json"];

const vaultRefsOfRegistryJson = (registryJson: string): readonly string[] => {
  const parsed: unknown = parseJcs(registryJson);
  if (!isJcsObject(parsed)) return [];
  const resources = parsed["resources"];
  if (!isJcsObject(resources)) return [];
  const refs = objectValues(resources).flatMap((resource) => {
    if (!isJcsObject(resource)) return [];
    const vaultRefs = resource["vault_refs"];
    return isArrayOf(vaultRefs) ? vaultRefs.filter((ref): ref is string => typeof ref === "string") : [];
  });
  return [...new Set(refs)].sort(cmpLex);
};

const assertArtifactMatchesDb = (name: string, artifact: Uint8Array | undefined, expected: Uint8Array): void => {
  if (artifact === undefined) return;
  if (artifact.byteLength === expected.byteLength && artifact.every((byte, i) => byte === expected[i])) return;
  throw createCapcliError({
    code: DiagCode.E_SCHEMA_DRIFT,
    remedy: `bundle artifact ${name} does not match the DB registry row; refusing hydrate of tampered bundle bytes`,
    culprit: "engine",
  });
};

export function hydrateBundleDir(store: EngineStore, bundleSha: string, destDir: string): string {
  return hydrateBundleArtifacts(store, bundleSha, destDir, ({ bundle, files, stateDir, storedEnv, fileEnv }) => {
    if (storedEnv === undefined || (fileEnv !== undefined && storedEnv !== fileEnv))
      throw createCapcliError({
        code: DiagCode.E_ENV_MISMATCH,
        remedy: "instance_config_json env and instance.json env disagree or are unreadable; refusing hydrate under an unverified env",
        culprit: "caller",
      });
    const registryBytes = utf8Bytes(bundle.registry_json);
    const contractsBytes = utf8Bytes(bundle.contracts_dts);
    const vaultRefsBytes = utf8Bytes(canonicalizeJcs(vaultRefsOfRegistryJson(bundle.registry_json)));
    assertArtifactMatchesDb("registry.json", files.get("registry.json"), registryBytes);
    assertArtifactMatchesDb("contracts.d.ts", files.get("contracts.d.ts"), contractsBytes);
    assertArtifactMatchesDb("vault_refs.json", files.get("vault_refs.json"), vaultRefsBytes);
    const dirFiles: Record<string, Uint8Array> = Object.fromEntries([...files].filter(([name]) => !RESERVED_BUNDLE_FILES.includes(name)));
    const sigBytes = files.get("bundle.sig.json");
    verifyBundleFiles(
      {
        bundleSha256: bundle.bundle_sha256,
        files: {
          ...dirFiles,
          "registry.json": registryBytes,
          "contracts.d.ts": contractsBytes,
          "vault_refs.json": vaultRefsBytes,
        },
        sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes),
      },
      resolveBundleTrust(stateDir, "hydrate", storedEnv),
    );
  });
}
