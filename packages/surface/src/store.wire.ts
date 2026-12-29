import type { EngineStore } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { hydrateBundleArtifacts, readEngineScopedCounts, readInstanceConfig, withEngineDb } from "@capcli/engine";
import { listPendingApplies, resolveBundleTrust, verifyBundleFiles } from "@capcli/governance";
import type { AttentionSnapshot, QueuedApplyRow, RuntimeEnv } from "@capcli/protocol";
import { decodeUtf8, utf8Bytes } from "@capcli/protocol";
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

export function hydrateBundleDir(store: EngineStore, bundleSha: string, destDir: string): string {
  return hydrateBundleArtifacts(store, bundleSha, destDir, ({ bundle, files, stateDir }) => {
    const dirFiles: Record<string, Uint8Array> = Object.fromEntries([...files].filter(([name]) => name !== "bundle.sig.json"));
    const sigBytes = files.get("bundle.sig.json");
    verifyBundleFiles(
      {
        bundleSha256: bundle.bundle_sha256,
        files: {
          "registry.json": utf8Bytes(bundle.registry_json),
          "contracts.d.ts": utf8Bytes(bundle.contracts_dts),
          ...dirFiles,
        },
        sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes),
      },
      resolveBundleTrust(stateDir, "hydrate", readInstanceConfig(store).env),
    );
  });
}
