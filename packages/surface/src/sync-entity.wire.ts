import { type CapcliTransportVerb, type JcsObject, type RegistryViewEntry, TRANSPORT_HEADERS } from "@capcli/protocol";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { mergeBoundaryPaginationCore, withCursorFooterCore, withFrameMetaCore } from "./jcs-payload.core.js";
import type { VerbResult } from "./surface.types.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { buildSyncViewOptionsCore, enforceHeadlessBudget } from "./sync-options.core.js";
import { runSyncReadCycle } from "./sync-read.wire.js";
import type { CapcliTransportDeps, SyncSnapshotPayload } from "./transport.types.js";

export function hasRequestedOutFile(input: TransportInvocationInput): boolean {
  return (
    (typeof input.args["out"] === "string" && input.args["out"].length > 0) || (input.headers?.[TRANSPORT_HEADERS.OUT]?.length ?? 0) > 0
  );
}

export async function runEntitySyncCycle(
  deps: CapcliTransportDeps,
  input: TransportInvocationInput,
  cfg: {
    readonly verb: Extract<CapcliTransportVerb, "query" | "inspect" | "status">;
    readonly viewId: string;
    readonly viewEntry: RegistryViewEntry;
    readonly params: JsonObject;
    readonly principal: string;
    readonly scopeKey: string;
    readonly writeSeq: number;
    readonly effectiveTty: boolean;
    readonly activeBundleSha: string;
    readonly maxBudgetDefault: number;
    readonly nextCommand: string;
    readonly loadSnapshot: () => Promise<SyncSnapshotPayload>;
    readonly buildData?: (viewSha256: string, pagination: SyncSnapshotPayload["pagination"]) => JcsObject;
  },
): Promise<VerbResult> {
  const hasOut = hasRequestedOutFile(input);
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
        activeBundleSha: cfg.activeBundleSha,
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
  const data = { ...(cfg.buildData ? cfg.buildData(cycle.viewSha256, pagination) : { view: cfg.viewId }), ...sideData };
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
