import type { EngineStore } from "@capcli/engine";
import { assertWorkspaceSystemManifest, readActiveBundle, readActiveRegistry } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import type { InitCommandOptions, VerbResult } from "@capcli/protocol";
import { type RegistryJson, SKILL_MD_FILE, STARTER_CONTRACTS_DTS } from "@capcli/protocol";
import { existsSync, listDir } from "@capcli/runtime";
import { templateDryRunResult } from "./init-template.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { assertKnownSlice } from "./surface-policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

export function activeContracts(ctx: SurfaceContext): {
  readonly dts: string;
  readonly registry: RegistryJson | null;
} {
  if (!existsSync(ctx.storePath)) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const store = openEngineStore({
    dbPath: ctx.storePath,
    mustExist: true,
    policy: { kind: "readonly", workspaceDir: ctx.workspaceDir, stateDir: ctx.stateDir, allowDrift: true },
  });
  try {
    assertWorkspaceSystemManifest(ctx.workspaceDir);
    return readActiveContracts(store);
  } finally {
    store.close();
  }
}

function readActiveContracts(store: EngineStore): ReturnType<typeof activeContracts> {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const dts = bundle.contracts_dts.length > 0 ? bundle.contracts_dts : STARTER_CONTRACTS_DTS;
  return { dts, registry: readActiveRegistry(store) };
}

export function knownCellIds(ctx: SurfaceContext): ReadonlySet<string> {
  const known = new Set<string>();
  for (const entry of listDir(`${ctx.workspaceDir}/cells`)) known.add(entry.replace(/\.ts$/, ""));
  const { registry } = activeContracts(ctx);
  for (const cellId of Object.keys(registry?.cells ?? {})) known.add(cellId);
  return known;
}

function initModeOf(head: string | undefined, options: InitCommandOptions): string {
  if (head === "scaffold" || options.fromCorr !== undefined) return "scaffold";
  if (head === "resource" || options.openapi !== undefined) return "resource";
  if (head === "worktree" || options.sliceCell !== undefined) return "worktree";
  return options.refreshSurface ? "refresh-surface" : "workspace";
}

export function dryRunPlan(ctx: SurfaceContext, options: InitCommandOptions, positional: readonly string[]): VerbResult {
  if (options.profile !== undefined || options.template !== undefined) return templateDryRunResult(ctx, options);
  const head = positional[0];
  const mode = initModeOf(head, options);
  if (options.sliceCell !== undefined && options.sliceCell.length > 0) assertKnownSlice(knownCellIds(ctx), options.sliceCell);
  const mirror = mode === "workspace" ? resolveWorkspaceMirror(ctx.workspaceDir, options.mirror) : undefined;
  const wouldWrite: Record<string, readonly string[]> = {
    workspace: [
      ".capcli-root",
      "system.manifest",
      "tsconfig.json",
      SKILL_MD_FILE,
      ".capcli/worktree/contracts.d.ts",
      `${ctx.stateDir}/private/capcli.db`,
    ],
    scaffold: ["<scaffold file>"],
    resource: [`resources/${positional[1] ?? "api"}.ts`],
    worktree: [".capcli/worktree/sdk", ".capcli/worktree/contracts.d.ts"],
    "refresh-surface": [
      ".capcli/worktree/contracts.d.ts",
      "tsconfig.json",
      SKILL_MD_FILE,
      `${ctx.stateDir}/private/capcli.db instance_config_json reload from instance.json`,
    ],
  };
  return {
    ok: true,
    verb: "init",
    stateModified: false,
    data: {
      dry_run: true,
      mode,
      env: options.env ?? "dev",
      ...(mirror !== undefined ? { mirror } : {}),
      ...(options.sliceCell !== undefined ? { slice: options.sliceCell } : {}),
      would_write: wouldWrite[mode] ?? [],
    },
    nextCommand: "capcli init",
  };
}
