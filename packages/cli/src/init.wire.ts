import { grantPermit, initMirrorSeed, openEngineStore, synthesizePii } from "@capcli/engine";
import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
import type { CliEnvelope } from "@capcli/protocol";
import { okEnvelope } from "./envelope.core";
import { invokeRpcVerb, resolveRpcEndpoint } from "./rpc.wire";
import {
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
} from "./scaffold.core";
import { generateSkillMd } from "./surface-verify.wire";
import type { RpcFrame, VerbCommandOptions } from "./surface.types";

async function runInitResourceVerb(openapi: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  const input = {
    resource_id: options.target ?? "api",
    source: openapi,
    ops: options.ops ?? [],
    fetch_remote: Boolean(options.fetchRemote),
  };
  const synced = options.fetchRemote ? await fetchAndSyncOpenApiResource(input) : syncOpenApiResource(input, "{}");
  return okEnvelope("init", true, { resource_id: synced.resource_id, spec_sha256: synced.spec_sha256 }, options);
}

function runInitFromCorrVerb(fromCorr: string, options: VerbCommandOptions): CliEnvelope {
  const code = renderScaffoldFromCorrCore(synthesizePii({}, null, fromCorr), options.toKind ?? "cell", options.target ?? "draft");
  return okEnvelope("init", true, { scaffolded: code.length }, options);
}

async function runInitWorktreeVerb(sliceCell: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  const frame: RpcFrame = {
    verb: "init",
    payload: { slice_cell: sliceCell },
    scopeKey: options.scopeKey,
    intent: options.intent,
  };
  await invokeRpcVerb(resolveRpcEndpoint(options.env), frame, options.permit);
  return okEnvelope("init", true, { tsconfig: renderWorktreeTsconfigCore(true), slice: sliceCell }, options);
}

async function runInitWorkspaceVerb(workspaceDir: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  renderWorkspaceManifestCore(workspaceDir, options.mirror);
  renderWorktreeTsconfigCore(false);
  generateSkillMd(null);
  const store = openEngineStore(`${workspaceDir}/.capcli/private/capcli.db`);
  if (options.mirror !== undefined) await initMirrorSeed({ uri: options.mirror }, store.dbPath, options.env ?? "dev");
  grantPermit(store, { root_id: "root", principal: "human", taint: "clean", scope_key: "*", rights: ["*"], turn_budget: 1_000_000 });
  return okEnvelope("init", true, { initialized: true }, options);
}

export async function runInitVerb(workspaceDir: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  if (options.openapi !== undefined) return runInitResourceVerb(options.openapi, options);
  if (options.fromCorr !== undefined) return runInitFromCorrVerb(options.fromCorr, options);
  if (options.sliceCell !== undefined) return runInitWorktreeVerb(options.sliceCell, options);
  if (options.refreshSurface) return okEnvelope("init", true, { tsconfig: renderWorktreeTsconfigCore(true), slice: null }, options);
  return runInitWorkspaceVerb(workspaceDir, options);
}

export function runInitScaffoldVerb(kind: "cell" | "view" | "scenario", name: string): CliEnvelope {
  return okEnvelope("init", true, { file: renderScaffoldTargetCore(kind, name) }, {});
}
