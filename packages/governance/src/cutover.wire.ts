import { commitCutoverFullAtomic, compressBundleCells } from "@capcli/engine";
import {
  type BundleSwapRequest,
  type BundleSwapResponse,
  DiagCode,
  type FullCutoverCommitInput,
  type RegistryJson,
  type StagedBundleArtifact,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  objectEntries,
} from "@capcli/protocol";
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

/**
 * Schema hash carried on `bundle.swap` / `bundle_changed`: sha256 of the
 * canonical cell state schemas + schema versions, SQL view columns, and
 * external view params/row schemas. Bundle identity stays bundle_sha256;
 * this identifies the schema surface readers rebuild against.
 */
export const bundleSchemaHashCore = (registry: RegistryJson): string =>
  sha256Hex(
    canonicalizeJcs({
      cells: fromEntries(
        objectEntries(registry.cells).map(([cellId, cell]) => [cellId, { schema_ver: cell.schema_ver, state_schema: cell.state_schema }]),
      ),
      views: fromEntries(objectEntries(registry.views).map(([viewId, view]) => [viewId, view.columns])),
      external_views: fromEntries(
        objectEntries(registry.external_views ?? {}).map(([key, spec]) => [key, { params: spec.params, row: spec.row }]),
      ),
    }),
  );

export interface BundleSwapSeamInput {
  readonly request: BundleSwapRequest;
  /**
   * Embedded commit: runs the engine atomic cutover exactly once, which
   * emits `bundle_changed` in the same transaction. At-most-once is
   * enforced by governance; a second call throws.
   */
  readonly commitLocal: () => void;
}

/**
 * Injectable `bundle.swap` IPC seam. Surface wires the real bus call:
 * the callback scope IS the read quiesce — reads stay quiesced from
 * callback entry until the returned promise settles, and the callback
 * must not settle until the read path has resumed on the new bundle
 * (forward) or the restored bundle (rollback), including server rebuild.
 * Embedded: call `commitLocal()` once inside the quiesce, then ack.
 * Isolated: send `bundle.swap` to the kernel bus, which commits and
 * emits `bundle_changed` atomically; do not call `commitLocal`.
 * Either way the response must echo the request's to_sha/direction/
 * schema_hash; governance validates it before releasing the cutover lock.
 */
export type BundleSwapCallback = (input: BundleSwapSeamInput) => Promise<BundleSwapResponse>;

export interface CommitStagedBundleCutoverViaSwapInput extends CommitStagedBundleCutoverInput {
  readonly bundleSwap?: BundleSwapCallback | undefined;
  readonly direction?: "forward" | "rollback" | undefined;
}

/**
 * Cutover commit through the bundle.swap seam. Without a callback this is
 * a local-only commit (snapshot/scenario stores, no bus) and returns null;
 * real apply paths inject the bus callback and get the swap response.
 */
export async function commitStagedBundleCutoverViaSwap(input: CommitStagedBundleCutoverViaSwapInput): Promise<BundleSwapResponse | null> {
  const { bundleSwap, direction = "forward", ...commitInput } = input;
  if (bundleSwap === undefined) {
    commitStagedBundleCutover(commitInput);
    return null;
  }
  const request: BundleSwapRequest = {
    bundle_sha256: commitInput.staged.bundle_sha256,
    direction,
    schema_hash: bundleSchemaHashCore(commitInput.staged.registry),
  };
  let committed = false;
  const commitLocal = (): void => {
    if (committed)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "bundle.swap commitLocal called more than once",
        culprit: "engine",
      });
    committed = true;
    commitStagedBundleCutover(commitInput);
  };
  const response = await bundleSwap({ request, commitLocal });
  if (response.to_sha !== request.bundle_sha256 || response.direction !== request.direction || response.schema_hash !== request.schema_hash)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle.swap response does not echo request: to_sha=${response.to_sha} direction=${response.direction} schema_hash=${response.schema_hash}`,
      culprit: "engine",
    });
  return response;
}
