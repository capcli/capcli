import type { VerbResult } from "@capcli/protocol";
import { type CapcliTransportVerb, type JcsObject, type RegistryViewEntry, hasRequestedOutFile } from "@capcli/protocol";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import type { CapcliTransportDeps, SyncSnapshotPayload } from "./dyffr.types.js";
import { mergeBoundaryPaginationCore, withCursorFooterCore, withFrameMetaCore } from "./jcs-payload.core.js";
import { buildSyncCryptoProvider } from "./sync-cache.wire.js";
import { buildSyncViewOptionsCore, enforceHeadlessBudget } from "./sync-options.core.js";
import { runSyncReadCycle } from "./sync-read.wire.js";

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
    readonly loadSnapshot: () => SyncSnapshotPayload;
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
      viewId: cfg.viewId,
      params: cfg.params,
      scopeKey: cfg.scopeKey,
      principal: cfg.principal,
      crypto: buildSyncCryptoProvider(deps.syncDbHandle),
      syncDb: deps.syncDbHandle,
      protocolVer: deps.syncDb.protocolVer,
      currWriteSeq: cfg.writeSeq,
      activeBundleSha: cfg.activeBundleSha,
      view: viewOpts,
      sinceToken: input.sync.since,
      haveToken: input.sync.have,
      loadSnapshot: cfg.loadSnapshot,
    },
    cfg.viewEntry,
  );
  const pagination = mergeBoundaryPaginationCore(cycle.frame.json, cycle.pagination, cfg.viewEntry.priority_col, cfg.viewEntry.key_col);
  const data = cfg.buildData ? cfg.buildData(cycle.viewSha256, pagination) : { view: cfg.viewId };
  return {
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
            json: withFrameMetaCore(cycle.frame.json, cfg.viewId, pagination),
          },
    nextCommand: cfg.nextCommand,
  };
}
