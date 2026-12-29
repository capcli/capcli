import type { VerbResult } from "@capcli/protocol";
import { type CapcliTransportVerb, type JcsObject, TOKEN_CAGE, type ViewSpec, hasRequestedOutFileCore } from "@capcli/protocol";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { mergeBoundaryPaginationCore, withCursorFooterCore, withFrameMetaCore } from "./jcs-payload.core.js";

import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { buildSyncViewOptionsCore, enforceHeadlessBudget } from "./sync-options.core.js";
import { runSyncReadCycle } from "./sync-read.wire.js";
import type { CapcliTransportDeps, SyncSnapshotPayload } from "./transport.types.js";

interface EntitySyncCfg {
  readonly verb: Extract<CapcliTransportVerb, "query" | "inspect" | "status">;
  readonly viewId: string;
  readonly viewEntry: ViewSpec;
  readonly params: JsonObject;
  readonly principal: string;
  readonly scopeKey: string;
  readonly writeSeq: number;
  readonly effectiveTty: boolean;
  readonly activeBundleSha: string;
  readonly maxBudgetDefault: number;
  readonly nextCommand: string;
  readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
  readonly buildData?: ((view_sha256: string, pagination: SyncSnapshotPayload["pagination"]) => JcsObject) | undefined;
}

export async function runEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: EntitySyncCfg,
): Promise<VerbResult> {
  const hasOut = hasRequestedOutFileCore({ args: input.args, headers: input.headers });
  const viewOpts = {
    ...buildSyncViewOptionsCore(input.sync),
    budget: enforceHeadlessBudget(input.sync.budget, cfg.effectiveTty, hasOut, cfg.maxBudgetDefault),
  };
  const cycle = await runSyncReadCycle(
    {
      session: {
        protocolVer: deps.syncDb.protocolVer,
        principal: cfg.principal,
        scopeKey: cfg.scopeKey,
        crypto: buildSyncCryptoProvider(deps.syncDbHandle),
        syncDb: deps.syncDbHandle,
        active_bundle_sha: cfg.activeBundleSha,
      },
      viewId: cfg.viewId,
      params: cfg.params,
      currWriteSeq: cfg.writeSeq,
      view: viewOpts,
      sinceToken: input.sync.since,
      haveToken: input.sync.have,
      loadSnapshot: cfg.loadSnapshot,
    },
    cfg.viewEntry,
  );
  const pagination = mergeBoundaryPaginationCore(cycle.frame.json, cycle.pagination, cfg.viewEntry.priority_col, cfg.viewEntry.key_col);
  const sideData: JcsObject = {
    ...(cycle.taint !== undefined ? { taint: cycle.taint } : {}),
    ...(cycle.degraded !== undefined ? { degraded: cycle.degraded } : {}),
    ...(cycle.quarantined_count !== undefined ? { quarantined_count: cycle.quarantined_count } : {}),
    ...(cycle.stale_snapshot !== undefined ? { stale_snapshot: cycle.stale_snapshot } : {}),
  };
  const data = { ...(cfg.buildData ? cfg.buildData(cycle.view_sha256, pagination) : { view: cfg.viewId }), ...sideData };
  return {
    ok: true,
    verb: cfg.verb,
    stateModified: false,
    data,
    entities: cycle.frame.renderEntities,
    syncFrame:
      cycle.frame.kind === "plan"
        ? undefined
        : {
            kind: cycle.frame.kind,
            token: cycle.frame.token,
            text: withCursorFooterCore(cycle.frame.text, pagination),
            json: withFrameMetaCore(cycle.frame.json, cfg.viewId, pagination, data),
          },
    nextCommand: cfg.nextCommand,
  };
}

export function runQueryEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: Omit<EntitySyncCfg, "verb" | "writeSeq" | "activeBundleSha" | "maxBudgetDefault" | "nextCommand"> & {
    readonly verb: Extract<CapcliTransportVerb, "query" | "inspect">;
    readonly meta: { readonly write_seq: number; readonly active_bundle_sha: string | null };
  },
): Promise<VerbResult> {
  const { meta, ...rest } = cfg;
  return runEntitySyncCycle(deps, input, {
    ...rest,
    writeSeq: meta.write_seq,
    activeBundleSha: meta.active_bundle_sha ?? "",
    maxBudgetDefault: TOKEN_CAGE.L3_LEAF_TOKENS,
    nextCommand: `capcli query ${cfg.viewId}`,
  });
}
