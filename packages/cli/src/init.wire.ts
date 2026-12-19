import {
  authenticatePermit,
  grantPermit,
  initMirrorSeed,
  initRuntimeMeta,
  narrowScopeKey,
  openEngineStore,
  readActiveRegistry,
  readJournalByCorrScoped,
  synthesizePii,
} from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { createCapcliError } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import {
  type SurfaceContext,
  type VerbCommandOptions,
  type VerbResult,
  fileExists,
  generateSkillMd,
  materializeEmbeddedSdk,
  newTraceId,
  readOptionalTextFile,
  resolveWorkspaceMirror,
  writeTextFile,
} from "@capcli/surface";
import { assertSafeId } from "@dyffr/contracts";
import { invokeRpcControlVerb } from "./rpc-client.wire";
import {
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { isPathInsideDirAdapter, removePathAdapter, writeSecretFileAdapter } from "./stdio.adapter";

const STARTER_CONTRACTS_DTS =
  "export interface CellMessages { readonly _unaugmented?: true | undefined; }\n" +
  "export interface TopicMessages { readonly _unaugmented?: true | undefined; }\n" +
  "export interface IoOperations { readonly _unaugmented?: true | undefined; }\n" +
  "export interface Views { readonly _unaugmented?: true | undefined; }\n";

async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  openapi: string,
  options: VerbCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
  if (!options.fetchRemote && !fileExists(openapi)) {
    throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
  }
  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
  }
  const rawLocal = options.fetchRemote ? null : readOptionalTextFile(openapi);
  const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
  writeTextFile(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
  return {
    verb: "init",
    stateModified: true,
    data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    nextCommand: `capcli inspect resource:${synced.resource_id}`,
  };
}

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: VerbCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
  const store = openEngineStore(ctx.storePath);
  try {
    const auth = authenticatePermit(store, {
      bearerToken: options.permit ?? ctx.permitToken,
      peerUid: ctx.peerUid,
      hostUid: ctx.hostUid,
    });
    const rows = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scopeKey));
    const first = rows[0];
    if (first === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
    const scrubbed = synthesizePii(
      { target: first.target, input: parseJcs(first.input_json), effects: parseJcs(first.effects_json) },
      null,
      fromCorr,
    );
    const kind = options.toKind ?? "fixture";
    const code = renderScaffoldFromCorrCore(scrubbed, kind, fromCorr);
    return { verb: "init", stateModified: false, data: { corr_id: fromCorr, kind, code }, nextCommand: "capcli verify --fast" };
  } finally {
    store.close();
  }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string): Promise<VerbResult> {
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  materializeEmbeddedSdk(worktreeDir);
  if (ctx.endpoint !== undefined) {
    const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, dts);
  }
  return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
}

async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
  }
  const env = options.env ?? "dev";
  const instanceId = newTraceId();
  const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
  const instanceConfigJson = renderInstanceConfigCore(env);
  const createdPaths: string[] = [];
  const track = (path: string): string => {
    if (!fileExists(path)) createdPaths.push(path);
    return path;
  };
  let store: ReturnType<typeof openEngineStore> | undefined;
  try {
    if (!fileExists(stateDir)) track(stateDir);
    else {
      track(`${stateDir}/private`);
      track(`${stateDir}/public`);
    }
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
              taint: "clean",
              scope_key: options.scopeKey ?? "*",
              rights: ["view:*"],
              turn_budget: 1_000,
            })
          : null;
      writeSecretFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
      writeSecretFileAdapter(`${stateDir}/private/keys/root.key`, granted.token);
      if (agentGranted !== null) writeSecretFileAdapter(`${stateDir}/private/keys/agent.key`, agentGranted.token);
      materializeEmbeddedSdk(`${stateDir}/public`);
      writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
      if (stateDir !== `${workspaceDir}/.capcli`) {
        track(`${workspaceDir}/.capcli/worktree`);
        materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
        writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
      }
      writeTextFile(track(`${workspaceDir}/system.manifest`), renderWorkspaceManifestCore());
      writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfigCore());
      writeTextFile(track(`${workspaceDir}/SKILL.md`), generateSkillMd(null));
      if (options.seed) {
        writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTargetCore("cell", "starter"));
        writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTargetCore("view", "starter"));
        writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTargetCore("scenario", "starter"));
      }
      writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
      return {
        verb: "init",
        stateModified: true,
        data: {
          initialized: true,
          instance_id: instanceId,
          root_permit_id: granted.permit_id,
          root_key_path: `${stateDir}/private/keys/root.key`,
        },
        nextCommand: "capcli status",
      };
    } finally {
      store?.close();
    }
  } catch (err) {
    for (const p of createdPaths.reverse()) removePathAdapter(p);
    throw err;
  }
}

function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.toKind === "fixture" || opts.toKind === "mock") {
    throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
  }
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const { workspaceDir, storePath } = ctx;
  let registry = null;
  if (fileExists(storePath)) {
    const store = openEngineStore(storePath);
    try {
      registry = readActiveRegistry(store);
    } finally {
      store.close();
    }
  }
  const tsconfig = renderWorktreeTsconfigCore();
  writeTextFile(`${workspaceDir}/tsconfig.json`, tsconfig);
  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(registry));
  return {
    verb: "init",
    stateModified: true,
    data: { tsconfig, slice: null },
    nextCommand: "capcli status",
  };
}

async function routeInitSubVerb(
  ctx: SurfaceContext,
  options: VerbCommandOptions,
  positional: readonly string[],
): Promise<VerbResult | undefined> {
  const workspaceDir = ctx.workspaceDir;
  if (positional[0] === "scaffold" && options.fromCorr === undefined) {
    const hasKindPos = positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario";
    const name = hasKindPos ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
  }
  if (options.openapi !== undefined) {
    const resourceName = positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");
    return runInitResourceVerb(workspaceDir, resourceName, options.openapi, options);
  }
  if (options.inferFromProbe !== undefined) throw createCapcliError("E_BANNED_FLAG", "--infer-from-probe is not supported", "caller");
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
  if (options.refreshSurface) return runInitSurfaceRefreshVerb(ctx);
  return undefined;
}

export async function runInitVerb(
  ctx: SurfaceContext,
  options: VerbCommandOptions,
  positional: readonly string[] = [],
): Promise<VerbResult> {
  const routed = await routeInitSubVerb(ctx, options, positional);
  if (routed !== undefined) return routed;
  return runInitWorkspaceVerb(ctx, options);
}

function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
  const safeName = assertSafeId(name, "scaffold_name");
  const content = renderScaffoldTargetCore(kind, safeName);
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFile(`${workspaceDir}/${relPath}`, content);
  return {
    verb: "init",
    stateModified: true,
    data: { file: relPath },
    nextCommand: "capcli verify --fast",
  };
}
