import { replayDlqSignal } from "@capcli/engine";
import { type AuthenticatedPermit, DiagCode, createCapcliError } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { SurfaceStore } from "./store.wire.js";
import type { EmitCommandOptions, VerbResult } from "./surface.types.js";

export async function runReplayDlq(store: SurfaceStore, auth: AuthenticatedPermit, opts: EmitCommandOptions): Promise<VerbResult> {
  if (auth.principal !== "human") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires human principal" });
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires root scope" });
  if (opts.dryRun !== true && opts.confirm !== true)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "replay-dlq requires --dry-run or --confirm" });
  const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun), nowMs());
  return {
    ok: true,
    verb: "emit",
    stateModified: replayed.state_modified,
    data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
    nextCommand: "capcli status",
  };
}
