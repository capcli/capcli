import type { EngineStore } from "@capcli/engine";
import { grantPermit, initMirrorSeed, initRuntimeMeta } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { ensureVaultKeyFile } from "@capcli/io-server";
import type { InitCommandOptions, VerbResult } from "@capcli/protocol";
import { DiagCode, SKILL_MD_FILE, STARTER_CONTRACTS_DTS, createCapcliError, utf8Bytes } from "@capcli/protocol";
import { generateEd25519KeyPairSync, writePrivateKeyFileAtomic } from "@capcli/runtime";
import { writeAtomicBytes } from "@capcli/runtime";
import { nowMs, removeTree } from "@capcli/runtime";
import { fileExists, join, newTraceId, writeTextFile } from "@capcli/runtime";
import { type InitTemplatePlan, applyInitTemplatePlan } from "./init-template.wire.js";
import { materializeEmbeddedSdk, materializeWorktreeSdk } from "./materialize.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";
import { syncSkillMd } from "./skill.wire.js";
import type { SurfaceContext } from "./surface.types.js";

export function ensureBundleSigningKey(stateDir: string): string {
  const keyPath = join(stateDir, "private", "keys", "bundle-signing.key");
  if (!fileExists(keyPath)) writePrivateKeyFileAtomic(keyPath, generateEd25519KeyPairSync().privateKeyPem);
  return keyPath;
}

const createTracker = () => {
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExists(path)) createdPaths.push(path);
    return path;
  };
  return {
    track,
    rollback: () => {
      for (const p of createdPaths.reverse()) removeTree(p);
    },
  };
};

interface InitFilesInput {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly instanceId: string;
  readonly instanceConfigJson: string;
  readonly rootToken: string;
  readonly agentToken: string | null;
  readonly mirrorUri: string | undefined;
  readonly rpcAddr: string | undefined;
  readonly seed: boolean;
  readonly track: (p: string) => string;
  readonly ctx: SurfaceContext;
  readonly templatePlan?: InitTemplatePlan | undefined;
}

const writeInitFiles = (input: InitFilesInput): string => {
  const {
    workspaceDir,
    stateDir,
    instanceId,
    instanceConfigJson,
    rootToken,
    agentToken,
    mirrorUri,
    rpcAddr,
    seed,
    track,
    ctx,
    templatePlan,
  } = input;
  writeAtomicBytes(`${stateDir}/private/instance.json`, utf8Bytes(instanceConfigJson), { mode: 0o600, dirMode: 0o700 });
  writeAtomicBytes(`${stateDir}/private/keys/root.key`, utf8Bytes(rootToken), { mode: 0o600, dirMode: 0o700 });
  ensureBundleSigningKey(stateDir);
  const vaultKeyPath = ensureVaultKeyFile(stateDir);
  if (agentToken !== null) writeAtomicBytes(`${stateDir}/private/keys/agent.key`, utf8Bytes(agentToken), { mode: 0o600, dirMode: 0o700 });
  materializeEmbeddedSdk(`${stateDir}/public`);
  writeTextFile(`${stateDir}/public/contracts.d.ts`, STARTER_CONTRACTS_DTS);
  track(`${workspaceDir}/.capcli/worktree`);
  materializeWorktreeSdk(`${workspaceDir}/.capcli/worktree`, STARTER_CONTRACTS_DTS);
  writeTextFile(track(`${workspaceDir}/system.manifest`), templatePlan?.systemManifestText ?? renderWorkspaceManifest());
  writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfig());
  track(`${workspaceDir}/${SKILL_MD_FILE}`);
  syncSkillMd(workspaceDir);
  if (seed) {
    writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTarget("cell", "starter"));
    writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTarget("view", "starter"));
    writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTarget("scenario", "starter"));
  }
  if (templatePlan !== undefined) applyInitTemplatePlan(ctx, templatePlan, track);
  writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfig(instanceId, mirrorUri, rpcAddr));
  return vaultKeyPath;
};

function assertWorkspaceUninitialized(ctx: SurfaceContext): void {
  if (fileExists(ctx.storePath) || fileExists(`${ctx.workspaceDir}/.capcli-root`)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "workspace already initialized; run capcli init --refresh-surface",
      culprit: "caller",
    });
  }
}

export async function runInitWorkspaceVerb(
  ctx: SurfaceContext,
  options: InitCommandOptions,
  templatePlan?: InitTemplatePlan,
): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
  assertWorkspaceUninitialized(ctx);
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const instanceConfigJson = renderInstanceConfig(env, templatePlan?.servers ?? []);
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
    `${stateDir}/private/keys/vault.key`,
    `${stateDir}/public/contracts.d.ts`,
  ])
    tracker.track(p);
  let store: EngineStore | undefined;
  try {
    store = openEngineStore({ dbPath: ctx.storePath, policy: { kind: "bootstrap" } });
    try {
      initRuntimeMeta(store, instanceId, instanceConfigJson);
      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId, nowMs(), createS3Deps());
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
      const vaultKeyPath = writeInitFiles({
        workspaceDir,
        stateDir,
        instanceId,
        instanceConfigJson,
        rootToken: granted.token,
        agentToken: agentGranted?.token ?? null,
        mirrorUri,
        rpcAddr: options.rpcAddr,
        seed: Boolean(options.seed),
        track: tracker.track,
        ctx,
        templatePlan,
      });
      return {
        ok: true,
        verb: "init",
        stateModified: true,
        data: {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: join(stateDir, "private", "keys", "root.key"),
          bundle_signing_key_path: join(stateDir, "private", "keys", "bundle-signing.key"),
          vault_key_path: vaultKeyPath,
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
