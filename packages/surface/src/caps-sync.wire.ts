import { type AuthenticatedPermit, TOKEN_CAGE } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import type { JsonObject, TransportInvocationInput } from "@dyffr/contracts";
import { assertFieldsKnownCore } from "./args.core.js";
import { CAPS_VIEW_ENTRY, toCapsSyncEntitiesCore } from "./caps-sync.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { computeSnapshotSha } from "./receipt.core.js";
import { buildCapsSnapshot } from "./registry-projection.wire.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { assertKnownSlice } from "./surface-policy.core.js";
import type { StatusCommandOptions, VerbResult } from "./surface.types.js";
import { runEntitySyncCycle } from "./sync-entity.wire.js";
import type { CapcliTransportDeps } from "./transport.types.js";

export async function runCapsSyncCycle(args: {
  readonly deps: CapcliTransportDeps;
  readonly input: TransportInvocationInput;
  readonly auth: AuthenticatedPermit;
  readonly scopeKey: string;
  readonly opts: StatusCommandOptions;
  readonly effectiveTty: boolean;
}): Promise<VerbResult> {
  const { deps, input, auth, scopeKey, opts, effectiveTty } = args;
  if (opts.sliceCell !== undefined) assertKnownSlice(new Set(Object.keys(readActiveRegistryJson(deps.store)?.cells ?? {})), opts.sliceCell);
  const {
    caps: fullCaps,
    writeSeq,
    activeBundleSha,
  } = await buildCapsSnapshot(deps.store, auth, scopeKey, opts, deps.supervisor, Number.MAX_SAFE_INTEGER);
  const caps = opts.attention ? { ...fullCaps, servers: fullCaps.servers.filter((server) => server.status !== "up") } : fullCaps;
  const entities = toCapsSyncEntitiesCore(caps);
  assertFieldsKnownCore("caps", input.sync.fields, CAPS_VIEW_ENTRY);
  const params: JsonObject = {
    attention: Boolean(opts.attention),
    permit_id: auth.id,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
  };
  return runEntitySyncCycle(deps, input, {
    verb: "status",
    viewId: "caps",
    viewEntry: CAPS_VIEW_ENTRY,
    params,
    principal: auth.principal,
    scopeKey,
    writeSeq,
    effectiveTty,
    activeBundleSha,
    maxBudgetDefault: TOKEN_CAGE.L2_CAPS_TOKENS,
    nextCommand: caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify",
    loadSnapshot: async () => ({
      items: entities,
      readEpoch: writeSeq,
      viewSha256: computeSnapshotSha("caps", entities, sha256Hex),
      pagination: { has_more: false, next_cursor: null },
    }),
    buildData: () => toJcsObjectCore(caps),
  });
}
