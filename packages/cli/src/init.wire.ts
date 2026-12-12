import { grantPermit, initMirrorSeed, openEngineStore } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import { createCapcliError } from "@capcli/protocol";
import { resolveStateDirCore } from "./dyffr.core";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { invokeRpcControlVerb, resolveRpcEndpoint } from "./rpc.wire";
import {
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { newTraceIdAdapter, readEnvVarAdapter } from "./stdio.adapter";
import { generateSkillMd } from "./surface-verify.wire";
import type { VerbCommandOptions, VerbResult } from "./surface.types";
import { rejectUnimplementedCore } from "./unimplemented.core";

async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  openapi: string,
  options: VerbCommandOptions,
): Promise<VerbResult> {
  const input = { resource_id: resourceId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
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
  return rejectUnimplementedCore(`init.loadCorrFromJournal(${fromCorr})`);
}

async function runInitWorktreeVerb(workspaceDir: string, sliceCell: string, options: VerbCommandOptions): Promise<VerbResult> {
  const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
  await invokeRpcControlVerb(resolveRpcEndpoint(stateDir), "init", { slice_cell: sliceCell }, options.permit);
  materializeEmbeddedSdkAdapter(`${workspaceDir}/.capcli/worktree`);
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
  return {
    verb: "init",
    stateModified: true,
    data: { tsconfig: renderWorktreeTsconfigCore(true), slice: sliceCell },
    nextCommand: "capcli verify --fast",
  };
}

async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<VerbResult> {
  const instanceId = newTraceIdAdapter();
  const stateDir = resolveStateDirCore(readEnvVarAdapter("CAPCLI_STATE_DIR"), workspaceDir);
  writeTextFileAdapter(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, options.mirror));
  writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(false));
  writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
  materializeEmbeddedSdkAdapter(`${stateDir}/public`);
  writeTextFileAdapter(
    `${stateDir}/private/instance.json`,
    JSON.stringify(
      {
        env: options.env ?? "dev",
        mirror_sync: false,
        topology_mode: "standalone",
        journal_archive_mode: "disabled",
        sim: { mode: "mock" },
        endpoints: {},
        vault: { backend: "env_or_host_store" },
        max_workers: 8,
      },
      null,
      2,
    ),
  );
  if (options.seed) {
    writeTextFileAdapter(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
    writeTextFileAdapter(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
    writeTextFileAdapter(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
  }
  const store = openEngineStore(`${stateDir}/private/capcli.db`);
  try {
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

export async function runInitVerb(
  workspaceDir: string,
  options: VerbCommandOptions,
  positional: readonly string[] = [],
): Promise<VerbResult> {
  if (positional[0] === "scaffold" && options.fromCorr === undefined) {
    const kind = positional[1] === "view" || positional[1] === "scenario" ? positional[1] : "cell";
    return runInitScaffoldVerb(kind, positional[2] ?? "draft");
  }
  if (options.openapi !== undefined)
    return runInitResourceVerb(workspaceDir, positional[1] ?? options.target ?? "api", options.openapi, options);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
  if (options.sliceCell !== undefined) return runInitWorktreeVerb(workspaceDir, options.sliceCell, options);
  if (options.refreshSurface) {
    writeTextFileAdapter(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore(true));
    writeTextFileAdapter(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
    return {
      verb: "init",
      stateModified: true,
      data: { tsconfig: renderWorktreeTsconfigCore(true), slice: null },
      nextCommand: "capcli status",
    };
  }
  return runInitWorkspaceVerb(workspaceDir, options);
}

export function runInitScaffoldVerb(kind: "cell" | "view" | "scenario", name: string): VerbResult {
  const content = renderScaffoldTargetCore(kind, name);
  writeTextFileAdapter(`${kind}s/${name}.${kind === "view" ? "sql" : "ts"}`, content);
  return {
    verb: "init",
    stateModified: true,
    data: { file: `${kind}s/${name}.${kind === "view" ? "sql" : "ts"}` },
    nextCommand: "capcli verify --fast",
  };
}
