import {
  assertWorkspaceSystemManifest,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { DiagCode } from "@capcli/protocol";
import { STARTER_CONTRACTS_DTS, createCapcliError } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { listDir, pathExists } from "@capcli/runtime";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import { SKILL_MD_FILE } from "./skill.core.js";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";

export function activeContracts(ctx: SurfaceContext): {
  readonly dts: string;
  readonly registry: ReturnType<typeof parseRegistryJson> | null;
} {
  if (!pathExists(ctx.storePath)) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const store = openEngineStore(ctx.storePath);
  try {
    syncInstanceConfigForStore(store);
    assertWorkspaceSystemManifest(ctx.workspaceDir);
    return readActiveContracts(store);
  } finally {
    store.close();
  }
}

function readActiveContracts(store: ReturnType<typeof openEngineStore>): ReturnType<typeof activeContracts> {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) return { dts: STARTER_CONTRACTS_DTS, registry: null };
  const dts = bundle.contracts_dts.length > 0 ? bundle.contracts_dts : STARTER_CONTRACTS_DTS;
  return { dts, registry: parseRegistryJson(bundle.registry_json) };
}

function knownCellIds(ctx: SurfaceContext): ReadonlySet<string> {
  const known = new Set<string>();
  for (const entry of listDir(`${ctx.workspaceDir}/cells`)) known.add(entry.replace(/\.ts$/, ""));
  const { registry } = activeContracts(ctx);
  for (const cellId of Object.keys(registry?.cells ?? {})) known.add(cellId);
  return known;
}

export function assertKnownSlice(ctx: SurfaceContext, sliceCell: string): void {
  if (sliceCell.length === 0) return;
  const known = knownCellIds(ctx);
  if (!known.has(sliceCell))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
      culprit: "caller",
    });
}

function initModeOf(head: string | undefined, options: VerbCommandOptions): string {
  if (head === "scaffold" || options.fromCorr !== undefined) return "scaffold";
  if (head === "resource" || options.openapi !== undefined) return "resource";
  if (head === "worktree" || options.sliceCell !== undefined) return "worktree";
  return options.refreshSurface ? "refresh-surface" : "workspace";
}

export function dryRunPlan(ctx: SurfaceContext, options: VerbCommandOptions, positional: readonly string[]): VerbResult {
  const head = positional[0];
  const mode = initModeOf(head, options);
  if (options.sliceCell !== undefined) assertKnownSlice(ctx, options.sliceCell);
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
    "refresh-surface": [".capcli/worktree/contracts.d.ts", "tsconfig.json", SKILL_MD_FILE],
  };
  return {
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
