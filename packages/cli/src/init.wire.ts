import { grantPermit, initMirrorSeed, openEngineStore, synthesizePii } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { materializeEmbeddedSdkAdapter, writeTextFileAdapter } from "./fs.adapter";
import { invokeRpcVerb, resolveRpcEndpoint } from "./rpc.wire";
import {
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { newTraceIdAdapter } from "./stdio.adapter";
import { generateSkillMd } from "./surface-verify.wire";
import type { RpcFrame, VerbCommandOptions, VerbResult } from "./surface.types";

async function runInitResourceVerb(openapi: string, options: VerbCommandOptions): Promise<VerbResult> {
  const input = {
    resource_id: options.target ?? "api",
    source: openapi,
    ops: options.ops ?? [],
    fetch_remote: Boolean(options.fetchRemote),
  };
  const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, "{}");
  return {
    verb: "init",
    stateModified: true,
    data: { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 },
    nextCommand: "capcli inspect resource:api",
  };
}

function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): VerbResult {
  const code = renderScaffoldFromCorrCore(synthesizePii({}, null, fromCorr), options.toKind ?? "cell", options.target ?? "draft");
  return { verb: "init", stateModified: true, data: { scaffolded: code.length }, nextCommand: "capcli verify --fast" };
}

async function runInitWorktreeVerb(sliceCell: string, options: VerbCommandOptions): Promise<VerbResult> {
  const frame: RpcFrame = {
    verb: "init",
    payload: { slice_cell: sliceCell },
    scopeKey: options.scopeKey,
    intent: options.intent,
  };
  await invokeRpcVerb(resolveRpcEndpoint(options.env), frame, options.permit);
  return {
    verb: "init",
    stateModified: true,
    data: { tsconfig: renderWorktreeTsconfigCore(true), slice: sliceCell },
    nextCommand: "capcli verify --fast",
  };
}

async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
  const instanceId = newTraceIdAdapter();
  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
  materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/public`);
  const store = openEngineStore(`${workspaceDir}/.capcli/private/capcli.db`);
  if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, options.env ?? "dev");
  grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "*", rights: ["*"], turn_budget: 1_000_000 });
  return { verb: "init", stateModified: true, data: { initialized: true }, nextCommand: "capcli status" };
}

export async function runInitVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
  if (options.openapi !== undefined) return runInitResourceVerb(options.openapi, options);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
  if (options.sliceCell !== undefined) return runInitWorktreeVerb(options.sliceCell, options);
  if (options.refreshSurface)
    return {
      verb: "init",
      stateModified: true,
      data: { tsconfig: renderWorktreeTsconfigCore(true), slice: null },
      nextCommand: "capcli status",
    };
  return runInitWorkspaceVerb(workspaceDir, options);
}

export function runInitScaffoldVerb(kind: "cell" | "view" | "scenario", name: string): VerbResult {
  return { verb: "init", stateModified: true, data: { file: renderScaffoldTargetCore(kind, name) }, nextCommand: "capcli verify --fast" };
}
