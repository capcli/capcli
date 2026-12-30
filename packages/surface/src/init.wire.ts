import {
  authenticatePermit,
  narrowScopeKey,
  openEngineStore,
  readActiveRegistry,
  readInstanceConfig,
  readInstanceFileConfig,
  readJournalByCorrScoped,
  redactSecrets,
  syncInstanceConfigFromFile,
  synthesizePii,
} from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import type { InitCommandOptions, VerbResult } from "@capcli/protocol";
import { DiagCode, assertSafeId, canonicalizeJcs, decodeUtf8, isArrayOf } from "@capcli/protocol";
import {
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SchemaNode,
  createCapcliError,
  isJcsObject,
  parseJcs,
  parseSignalTarget,
} from "@capcli/protocol";
import {
  fileExists,
  hmacSha256Hex,
  isAbsolute,
  isPathInsideDir,
  join,
  nowMs,
  readConfinedBytes,
  relative,
  resolveCanonicalPath,
  writeTextFile,
} from "@capcli/runtime";
import { activeContracts, dryRunPlan, knownCellIds } from "./init-plan.wire.js";
import { resolveInitTemplatePlan, templatePlanData } from "./init-template.wire.js";
import { ensureBundleSigningKey, runInitWorkspaceVerb } from "./init-workspace.wire.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { materializeEmbeddedSdk, materializeWorktreeSdk } from "./materialize.wire.js";
import { renderScaffoldFromCorr, renderScaffoldTarget, renderWorktreeTsconfig } from "./scaffold.core.js";
import { syncSkillMd } from "./skill.wire.js";
import { openExistingSurfaceStore, openReadonlySurfaceStore } from "./store.wire.js";
import { assertKnownSlice } from "./surface-policy.core.js";
import type { RemoteControlRpc } from "./surface.types.js";
import type { SurfaceContext } from "./surface.types.js";

function readFetchProfile(ctx: SurfaceContext): string | undefined {
  if (!fileExists(ctx.storePath)) return readInstanceFileConfig(ctx.stateDir)?.profile;
  const store = openExistingSurfaceStore(ctx);
  try {
    return readInstanceConfig(store).profile;
  } finally {
    store.close();
  }
}

function readLocalOpenApiSpec(ctx: SurfaceContext, openapi: string): string {
  const localPath = isAbsolute(openapi) ? openapi : join(ctx.workspaceDir, openapi);
  if (!fileExists(localPath)) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `openapi spec file not found: ${openapi}` });
  if (!isPathInsideDir(localPath, ctx.workspaceDir))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `openapi spec path escapes workspace: ${openapi}`,
      culprit: "caller",
    });
  const confinedRel = relative(resolveCanonicalPath(ctx.workspaceDir), resolveCanonicalPath(localPath)).replaceAll("\\", "/");
  return decodeUtf8(readConfinedBytes(ctx.workspaceDir, confinedRel, FROZEN_LIMITS.MAX_RPC_BYTES));
}

async function runInitResourceVerb(
  ctx: SurfaceContext,
  resourceId: string,
  openapi: string,
  options: InitCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeId(resourceId, "resource_id");
  if (options.fetchRemote && readFetchProfile(ctx) === "isolated")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy:
        "remote OpenAPI fetch is in-process egress and never runs under profile isolated; download the spec to a workspace file and run capcli init resource with the local file, or fetch during embedded/bootstrap init before switching the instance to isolated",
      culprit: "caller",
    });
  const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
  const synced = options.fetchRemote
    ? await fetchAndSyncOpenApiResource(input)
    : syncOpenApiResource(input, readLocalOpenApiSpec(ctx, openapi));
  writeTextFile(join(ctx.workspaceDir, "resources", `${synced.resource_id}.ts`), synced.generated_ts);
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    nextCommand: `capcli inspect resource:${synced.resource_id}`,
  };
}

function resolveCellMessageSchema(registry: NonNullable<ReturnType<typeof readActiveRegistry>>, target: string): SchemaNode {
  const parsed = parseSignalTarget(target);
  if (parsed.kind !== "cell" || parsed.msgName.length === 0)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `target ${target} does not resolve to a cell message; refusing to scaffold unsanitized`,
    });
  const cell = Object.hasOwn(registry.cells, parsed.cellId) ? registry.cells[parsed.cellId] : undefined;
  if (cell === undefined)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `cell ${parsed.cellId} not present in active registry` });
  const msg = Object.hasOwn(cell.messages, parsed.msgName) ? cell.messages[parsed.msgName] : undefined;
  if (msg === undefined)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `message ${parsed.msgName} not present in registry for cell ${parsed.cellId}`,
    });
  return msg.schema;
}

const effectKindsOf = (effects: JcsValue): readonly string[] =>
  isArrayOf(effects)
    ? effects.map((e) => (isJcsObject(e) && typeof e["kind"] === "string" && e["kind"].length > 0 ? e["kind"] : "Unknown"))
    : [];

function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: InitCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "missing --from-corr value" });
  const store = openReadonlySurfaceStore(ctx);
  try {
    const auth = authenticatePermit(store, { bearerToken: options.permit ?? ctx.permitToken, hostUid: ctx.hostUid }, nowMs());
    const registry = readActiveRegistry(store);
    if (registry === null)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: "no active bundle registry; cannot scrub --from-corr replay safely",
      });
    const first = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scopeKey))[0];
    if (first === undefined)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `no journal rows for corr_id ${fromCorr}` });
    const schema = resolveCellMessageSchema(registry, first.target);
    const effects = parseJcs(first.effects_json);
    const scrubbed = {
      target: first.target,
      input: synthesizePii(redactSecrets(parseJcs(first.input_json), schema), schema, fromCorr, hmacSha256Hex),
      effects,
    };
    const kind = options.toKind ?? "fixture";
    return {
      ok: true,
      verb: "init",
      stateModified: false,
      data: { corr_id: fromCorr, kind, code: renderScaffoldFromCorr(scrubbed, kind, fromCorr, effectKindsOf(effects)) },
      nextCommand: "capcli verify --fast",
    };
  } finally {
    store.close();
  }
}

async function runInitWorktreeVerb(ctx: SurfaceContext, sliceCell: string, rpc: RemoteControlRpc): Promise<VerbResult> {
  assertKnownSlice(knownCellIds(ctx), sliceCell);
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const local = activeContracts(ctx);
  materializeWorktreeSdk(worktreeDir, local.dts);
  if (ctx.endpoint !== undefined) {
    const res = await rpc.invokeControlVerb(ctx.endpoint, "worktree_sync", { slice: sliceCell }, ctx.permitToken);
    const dts = isJcsObject(res.data) && typeof res.data["contracts_dts"] === "string" ? res.data["contracts_dts"] : "";
    if (dts.length > 0) writeTextFile(`${worktreeDir}/contracts.d.ts`, dts);
  }
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: { worktree: worktreeDir, slice: sliceCell.length > 0 ? sliceCell : null, contracts_dts: `${worktreeDir}/contracts.d.ts` },
    nextCommand: "capcli verify --fast",
  };
}

function initScaffoldKind(positional: readonly string[], opts: InitCommandOptions): "cell" | "view" | "scenario" {
  if (positional[1] === "cell" || positional[1] === "view" || positional[1] === "scenario") return positional[1];
  if (opts.toKind === "fixture" || opts.toKind === "mock")
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `--to-${opts.toKind} requires --from-corr` });
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

function reloadInstanceConfig(ctx: SurfaceContext): JcsObject {
  if (!fileExists(ctx.storePath)) return { instance_config_reloaded: false };
  if (fileExists(join(ctx.stateDir, "public", "daemon.json")))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "stop the daemon with capcli down before capcli init --refresh-surface reloads instance.json into instance_config_json",
      culprit: "caller",
      nextCommand: "capcli down",
    });
  const fileConfig = readInstanceFileConfig(ctx.stateDir);
  const probe = openReadonlySurfaceStore({ ...ctx, allowDrift: true });
  try {
    const pinned = readInstanceConfig(probe);
    if (fileConfig === null || canonicalizeJcs(fileConfig) === canonicalizeJcs(pinned))
      return { instance_config_reloaded: true, env: pinned.env, sim_mode: pinned.sim.mode, servers: pinned.servers.length };
  } finally {
    probe.close();
  }
  const store = openEngineStore({ dbPath: ctx.storePath, mustExist: true, policy: { kind: "bootstrap" } });
  try {
    const config = syncInstanceConfigFromFile(store, ctx.stateDir);
    return { instance_config_reloaded: true, env: config.env, sim_mode: config.sim.mode, servers: config.servers.length };
  } finally {
    store.close();
  }
}

function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
  const reloaded = reloadInstanceConfig(ctx);
  ensureBundleSigningKey(ctx.stateDir);
  const worktreeDir = `${ctx.workspaceDir}/.capcli/worktree`;
  const active = activeContracts(ctx);
  materializeWorktreeSdk(worktreeDir, active.dts);
  materializeEmbeddedSdk(`${ctx.stateDir}/public`);
  writeTextFile(`${ctx.stateDir}/public/contracts.d.ts`, active.dts);
  const tsconfig = renderWorktreeTsconfig();
  writeTextFile(`${ctx.workspaceDir}/tsconfig.json`, tsconfig);
  syncSkillMd(ctx.workspaceDir, active.registry);
  return {
    ok: true,
    verb: "init",
    stateModified: true,
    data: { tsconfig, worktree: worktreeDir, slice: null, ...reloaded },
    nextCommand: "capcli status",
  };
}

const runInitScaffoldVerb = (workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult => {
  const safeName = assertSafeId(name, "scaffold_name");
  const relPath = `${kind}s/${safeName}.${kind === "view" ? "sql" : "ts"}`;
  writeTextFile(`${workspaceDir}/${relPath}`, renderScaffoldTarget(kind, safeName));
  return { ok: true, verb: "init", stateModified: true, data: { file: relPath }, nextCommand: "capcli verify --fast" };
};

const isScaffoldKindPos = (value: string | undefined): boolean => value === "cell" || value === "view" || value === "scenario";

const routeScaffoldSubVerb = (workspaceDir: string, options: InitCommandOptions, positional: readonly string[]): VerbResult | undefined => {
  if (positional[0] !== "scaffold" || options.fromCorr !== undefined) return undefined;
  const name = isScaffoldKindPos(positional[1]) ? (positional[2] ?? "draft") : (positional[1] ?? "draft");
  return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), name);
};

async function runInitTemplateVerb(ctx: SurfaceContext, options: InitCommandOptions): Promise<VerbResult> {
  const plan = resolveInitTemplatePlan(ctx, options);
  const result = await runInitWorkspaceVerb(ctx, options, plan);
  return { ...result, data: toJcsObjectCore({ ...result.data, ...templatePlanData(plan) }) };
}

const resourceIdOf = (positional: readonly string[]): string =>
  positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");

export async function runInitVerb(
  ctx: SurfaceContext,
  options: InitCommandOptions,
  positional: readonly string[],
  rpc: RemoteControlRpc,
): Promise<VerbResult> {
  if (options.dryRun) return dryRunPlan(ctx, options, positional);
  if (options.profile !== undefined || options.template !== undefined) return runInitTemplateVerb(ctx, options);
  const scaffold = routeScaffoldSubVerb(ctx.workspaceDir, options, positional);
  if (scaffold !== undefined) return scaffold;
  if (options.openapi !== undefined) return runInitResourceVerb(ctx, resourceIdOf(positional), options.openapi, options);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
  if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "", rpc);
  return options.refreshSurface ? runInitSurfaceRefreshVerb(ctx) : runInitWorkspaceVerb(ctx, options);
}
