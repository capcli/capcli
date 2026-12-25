import { commitCutoverFullAtomic, compressBundleCells } from "@capcli/engine";
import { type FullCutoverCommitInput, type StagedBundleArtifact, canonicalizeJcs, fromEntries, objectEntries } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { GovernanceStore } from "./engine-store.wire.js";

export interface CommitStagedBundleCutoverInput {
  readonly store: GovernanceStore;
  readonly staged: StagedBundleArtifact;
  readonly expectedBaseSha: string | null;
  readonly cellUpgrades: FullCutoverCommitInput["cell_upgrades"];
  readonly signalUpgrades: FullCutoverCommitInput["signal_upgrades"];
  readonly approvePendingId?: string | undefined;
  /**
   * Exact artifact bytes to commit (registry text + signed file set). When
   * omitted, the staged registry is canonicalized and cell_js_files are
   * committed as-is (scenario/snapshot stores).
   */
  readonly artifacts?: Readonly<Record<string, Uint8Array>> | undefined;
  readonly registryJson?: string | undefined;
  readonly nowMs: number;
}

/**
 * Single governance entry into the engine's atomic cutover commit. Callers
 * must finish every fallible pre-check (vault secret resolution, view
 * reproof, signature verification) before calling this: once it runs,
 * active_bundle_sha moves.
 */
export function commitStagedBundleCutover(input: CommitStagedBundleCutoverInput): void {
  const { store, staged, expectedBaseSha, cellUpgrades, signalUpgrades, approvePendingId, artifacts, registryJson, nowMs } = input;
  commitCutoverFullAtomic(
    store,
    {
      bundle: {
        bundle_sha256: staged.bundle_sha256,
        registry_json: registryJson ?? canonicalizeJcs(staged.registry),
        contracts_dts: staged.contracts_dts,
        artifacts_zst: compressBundleCells(artifacts ?? staged.cell_js_files),
      },
      expected_base_sha: expectedBaseSha,
      cell_upgrades: cellUpgrades,
      signal_upgrades: signalUpgrades,
      cell_indexes: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.indexes])),
      cell_schema_vers: fromEntries(objectEntries(staged.registry.cells).map(([cellId, cellEntry]) => [cellId, cellEntry.schema_ver])),
      max_indexes: staged.registry.limits.max_indexes,
      ...(approvePendingId !== undefined ? { approve_pending_id: approvePendingId } : {}),
      now_ms: nowMs,
    },
    sha256Hex,
  );
}
