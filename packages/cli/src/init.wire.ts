import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { UnimplementedError, createCapcliError } from "@capcli/protocol";
import { resolveStateDirCore } from "./dyffr.core";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import {
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { renderSkillMdCore } from "./skill.core";
import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
import type { VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeViewIdCore } from "./sync-cache.core";

async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  openapi: string,
  options: VerbCommandOptions,
): Promise<VerbResult> {
  const safeId = assertSafeViewIdCore(resourceId);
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

function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): VerbResult {
  if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
  void options.toKind;
  void renderScaffoldFromCorrCore;
  throw new UnimplementedError(`init.loadCorrFromJournal(${fromCorr})`);
}

function runInitWorktreeVerb(_workspaceDir: string, sliceCell: string): VerbResult {
  throw new UnimplementedError(`init.worktreeRpc(${sliceCell})`);
}

async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
  const instanceId = newTraceIdAdapter();
  const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
  materializeEmbeddedSdkAdapter(`${stateDir}/public`);
  const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
  writeTextFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
  if (options.seed) {
    writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
    writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
    writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
  }
  const store = openEngineStore(`${stateDir}/private/capcli.db`);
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
  return opts.toKind === "scenario" ? "scenario" : "cell";
}

export async function runInitVerb(
  workspaceDir: string,
  options: VerbCommandOptions,
  positional: readonly string[] = [],
): Promise<VerbResult> {
  if (positional[0] === "scaffold" && options.fromCorr === undefined) {
    return runInitScaffoldVerb(workspaceDir, initScaffoldKind(positional, options), positional[2] ?? "draft");
  }
  if (options.openapi !== undefined)
    return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
  if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
  if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell);
  if (options.refreshSurface) {
    const tsconfig = renderWorktreeTsconfigCore(true);
    writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, tsconfig);
    writeTextFileAdapter(`${workspaceDir}/SKILL.md`, renderSkillMdCore(null));
    return {
      verb: "init",
      stateModified: true,
      data: { tsconfig, slice: null },
      nextCommand: "capcli status",
    };
  }
  return runInitWorkspaceVerb(workspaceDir, options);
}

function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): VerbResult {
  const safeName = assertSafeViewIdCore(name);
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
