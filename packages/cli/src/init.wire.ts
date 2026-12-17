import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore, readJournalByCorr, synthesizePii } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { UnimplementedError, createCapcliError } from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";
import { fileExistsAdapter, materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { invokeRpcControlVerb } from "./rpc.wire";
import {
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { renderSkillMdCore } from "./skill.core";
import { newTraceIdAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeIdentifierCore } from "./sync-cache.core";

async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  openapi: string,
  options: VerbCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeIdentifierCore(resourceId);
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
  const rawLocal = options.fetchRemote ? null : readOptionalTextFileAdapter(openapi);
  if (!options.fetchRemote && rawLocal === null) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
  const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, rawLocal ?? "");
  writeTextFileAdapter(`${workspaceDir}/resources/${synced.resource_id}.ts`, synced.generated_ts);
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
    const rows = readJournalByCorr(store, fromCorr);
    if (rows.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
    const first = rows[0];
    const scrubbed = synthesizePii(
      { target: first?.target ?? "", input: first?.input_json ?? "{}", effects: first?.effects_json ?? "[]" },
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
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (ctx.endpoint !== undefined) {
    const res = await invokeRpcControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) writeTextFileAdapter(`${worktreeDir}/contracts.d.ts`, dts);
  }
  return { verb: "init", stateModified: true, data: { worktree: worktreeDir, slice: sliceCell }, nextCommand: "capcli verify --fast" };
}

async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOptions): Promise<VerbResult> {
  const { workspaceDir, stateDir } = ctx;
  if (fileExistsAdapter(ctx.storePath) || fileExistsAdapter(`${workspaceDir}/.capcli-root`)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
  }
  const instanceId = newTraceIdAdapter();
  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror, options.rpcAddr));
  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
  materializeEmbeddedSdkAdapter(`${stateDir}/public`);
  if (stateDir !== `${workspaceDir}/.capcli`) materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/worktree`);
  const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
  writeTextFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
  if (options.seed) {
    writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
    writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
    writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
  }
  const store = openEngineStore(ctx.storePath);
  try {
    initRuntimeMeta(store, instanceId, instanceConfigJson);
    if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, instanceId);
    const granted = grantPermit(store, {
      root_id: "root",
      principal: "human",
      taint: "clean",
      scope_key: "*",
      rights: ["*"],
      turn_budget: 1_000_000,
    });
    return {
      verb: "init",
      stateModified: true,
      data: { initialized: true, instance_id: instanceId, root_permit_id: granted.permit_id, token: granted.token },
      nextCommand: "capcli status",
    };
  } finally {
    store.close();
  }
}

function initScaffoldKind(positional: readonly string[], opts: VerbCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.toKind === "fixture" || opts.toKind === "mock") {
    throw createCapcliError("E_NEEDS_INPUT", `--to-${opts.toKind} requires --from-corr`);
  }
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

function runInitSurfaceRefreshVerb(workspaceDir: string): VerbResult {
  const tsconfig = renderWorktreeTsconfigCore();
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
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
    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), positional[2] ?? "draft");
  }
  if (options.openapi !== undefined) {
    return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
  }
  if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
  if (options.refreshSurface) return runInitSurfaceRefreshVerb(workspaceDir);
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
  const safeName = assertSafeIdentifierCore(name);
  const content = renderScaffoldTargetCore(kind, safeName);
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFileAdapter(`${workspaceDir}/${relPath}`, content);
  return {
    verb: "init",
    stateModified: true,
    data: { file: relPath },
    nextCommand: "capcli verify --fast",
  };
}
