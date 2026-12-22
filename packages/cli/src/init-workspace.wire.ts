import {
  ensureVaultKeyFile,
  generateEd25519KeyPairSync,
  grantPermit,
  initMirrorSeed,
  initRuntimeMeta,
  openEngineStore,
} from "@capcli/engine";
import { STARTER_CONTRACTS_DTS, createCapcliError } from "@capcli/protocol";
import {
  type SurfaceContext,
  type VerbCommandOptions,
  type VerbResult,
  fileExistsSurface,
  materializeEmbeddedSdk,
  materializeWorktreeSdkSurface,
  newTraceId,
  renderSkillMd,
  resolveWorkspaceMirror,
  writeTextFile,
} from "@capcli/surface";
import {
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core.js";
import { removePathAdapter, writeSecretFileAdapter } from "./stdio.adapter.js";

export function ensureBundleSigningKey(stateDir: string): string {
  const keyPath = `${stateDir}/private/keys/bundle-signing.key`;
  if (!fileExistsSurface(keyPath)) writeSecretFileAdapter(keyPath, generateEd25519KeyPairSync().privateKeyPem);
  return keyPath;
}

const createTracker = () => {
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExistsSurface(path)) createdPaths.push(path);
    return path;
  };
  return {
    track,
    rollback: () => {
      for (const p of createdPaths.reverse()) removePathAdapter(p);
    },
  };
};

const writeInitFiles = (
  workspaceDir: string,
  stateDir: string,
  instanceId: string,
  instanceConfigJson: string,
  rootToken: string,
  agentToken: string | null,
  mirrorUri: string | undefined,
  rpcAddr: string | undefined,
  seed: boolean,
  track: (p: string) => string,
): void => {
  writeSecretFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
  writeSecretFileAdapter(`${stateDir}/private/keys/root.key`, rootToken);
  ensureBundleSigningKey(stateDir);
  ensureVaultKeyFile(stateDir);
  if (agentToken !== null) writeSecretFileAdapter(`${stateDir}/private/keys/agent.key`, agentToken);
  materializeEmbeddedSdk(`${stateDir}/public`);
  writeTextFile(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  track(`${workspaceDir}/.capcli/worktree`);
  materializeWorktreeSdkSurface(`${workspaceDir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
  writeTextFile(track(`${workspaceDir}/system.manifest`), renderWorkspaceManifestCore());
  writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfigCore());
  writeTextFile(track(`${workspaceDir}/SKILL.md`), renderSkillMd());
  if (seed) {
    writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTargetCore("cell", "starter"));
    writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTargetCore("view", "starter"));
    writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTargetCore("scenario", "starter"));
  }
  writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, rpcAddr));
};

export async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
  if (fileExistsSurface(ctx.storePath) || fileExistsSurface(`${workspaceDir}/.capcli-root`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
  }
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const instanceConfigJson = renderInstanceConfigCore(env);
  const tracker = createTracker();
  for (const p of [
    stateDir,
    `${stateDir}/private`,
    `${stateDir}/private/keys`,
    `${stateDir}/public`,
    ctx.storePath,
    `${ctx.storePath}-wal`,
    `${ctx.storePath}-shm`,
    `${stateDir}/private/instance.json`,
    `${stateDir}/private/keys/root.key`,
    `${stateDir}/private/keys/agent.key`,
    `${stateDir}/private/keys/bundle-signing.key`,
    `${stateDir}/public/contracts.d.ts`,
  ])
    tracker.track(p);
  let store: ReturnType<typeof openEngineStore> | undefined;
  try {
    store = openEngineStore(ctx.storePath);
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
      const granted = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "*",
        rights: ["*"],
        turn_budget: 1_000_000,
      });
      const agentGranted =
        env !== "prod" || options.scopeKey !== undefined
          ? grantPermit(store, {
              root_id: granted.permit_id,
              principal: "agent",
              taint: env === "prod" ? "untrusted" : "clean",
              scope_key: options.scopeKey ?? "*",
              rights: ["view:*"],
              turn_budget: 1_000,
            })
          : null;
      writeInitFiles(
        workspaceDir,
        stateDir,
        instanceId,
        instanceConfigJson,
        granted.token,
        agentGranted?.token ?? null,
        mirrorUri,
        options.rpcAddr,
        Boolean(options.seed),
        tracker.track,
      );
      return {
        verb: "init",
        stateModified: true,
        data: {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: `${stateDir}/private/keys/root.key`,
          bundle_signing_key_path: `${stateDir}/private/keys/bundle-signing.key`,
          vault_key_path: `${stateDir}/private/keys/vault.key`,
          vault_backend: "aes256gcm",
        },
        nextCommand: "capcli status",
      };
    } finally {
      store.close();
    }
  } catch (err) {
    tracker.rollback();
    throw err;
  }
}
