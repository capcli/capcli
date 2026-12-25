import { hydrateBundleArtifacts, openEngineStore, readActiveBundle, readEngineScopedCounts } from "@capcli/engine";
import { listPendingApplies, parseRegistryJsonCore, resolveBundleTrust, verifyBundleFiles, withStoreDb } from "@capcli/governance";
import {
  type QueuedApplyRow,
  type RegistryJson,
  type RuntimeEnv,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  objectValues,
  utf8Bytes,
} from "@capcli/protocol";
import type { AttentionSnapshot } from "@capcli/protocol";
import { AWAITING_APPROVAL } from "./caps-projection.core.js";
import { projectAttentionSnapshot } from "./metrics.core.js";

/** Explicit engine store value (dbPath + caches + session + close). */
export type SurfaceStore = ReturnType<typeof openEngineStore>;

export interface OpenSurfaceStoreInput {
  readonly dbPath: string;
  readonly mustExist?: boolean | undefined;
  /** existing: seeded store, boot policy enforced. bootstrap: fresh/init opens. */
  readonly policy: "existing" | "bootstrap";
  readonly workspaceDir?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly requestedEnv?: RuntimeEnv | undefined;
}

export function openSurfaceStore(input: OpenSurfaceStoreInput): SurfaceStore {
  return openEngineStore({
    dbPath: input.dbPath,
    ...(input.mustExist !== undefined ? { mustExist: input.mustExist } : {}),
    policy:
      input.policy === "bootstrap"
        ? { kind: "bootstrap" }
        : {
            kind: "existing",
            ...(input.workspaceDir !== undefined ? { workspaceDir: input.workspaceDir } : {}),
            ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
            ...(input.requestedEnv !== undefined ? { requestedEnv: input.requestedEnv } : {}),
          },
  });
}

/** Pending applies live in governance pending-apply.repo over a session. */
export function listPendingAppliesForSurface(store: SurfaceStore): readonly QueuedApplyRow[] {
  return withStoreDb(store, "ro", (db) => listPendingApplies(db, "pending"));
}

export function readAttentionForSurface(store: SurfaceStore, scopeKey: string): AttentionSnapshot {
  return projectAttentionSnapshot(readEngineScopedCounts(store, scopeKey, AWAITING_APPROVAL));
}

/** Snake-case registry form surface projections consume; engine owns the camelCase cache. */
export function readActiveRegistryJson(store: SurfaceStore): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle === null ? null : parseRegistryJsonCore(bundle.registry_json);
}

/** Hydrate with governance trust verification over the unpacked files, before any write. */
export function hydrateBundleDir(store: SurfaceStore, bundleSha: string, destDir: string): string {
  return hydrateBundleArtifacts(store, bundleSha, destDir, ({ bundle, files, stateDir }) => {
    const dirFiles: Record<string, Uint8Array> = Object.fromEntries([...files].filter(([name]) => name !== "bundle.sig.json"));
    const sigBytes = files.get("bundle.sig.json");
    const vaultRefs = [...new Set(objectValues(parseRegistryJsonCore(bundle.registry_json).resources).flatMap((r) => r.vault_refs))].sort(
      cmpLex,
    );
    verifyBundleFiles(
      {
        bundleSha256: bundle.bundle_sha256,
        files: {
          "registry.json": utf8Bytes(bundle.registry_json),
          "contracts.d.ts": utf8Bytes(bundle.contracts_dts),
          ...(dirFiles["vault_refs.json"] === undefined ? { "vault_refs.json": utf8Bytes(canonicalizeJcs(vaultRefs)) } : {}),
          ...dirFiles,
        },
        sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes),
      },
      resolveBundleTrust(stateDir, "hydrate"),
    );
  });
}
