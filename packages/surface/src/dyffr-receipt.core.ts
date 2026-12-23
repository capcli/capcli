import { type JcsObject, type VerbResult, canonicalizeJcs, receiptOutFrame, sha256HexPure } from "@capcli/protocol";
import type { VerbCommandOptions } from "./surface.types.js";

export function computeSnapshotShaCore(viewId: string, items: readonly JcsObject[]): string {
  return sha256HexPure(canonicalizeJcs({ view: viewId, items }));
}

export function receiptOutResultCore(picked: VerbResult, opts: VerbCommandOptions, remoteMode: boolean): VerbResult {
  if (remoteMode || opts.out === undefined || opts.out.length === 0 || picked.failure !== undefined) return picked;
  return {
    ...picked,
    data: { out: opts.out },
    entities: undefined,
    presentation: undefined,
    syncFrame: receiptOutFrame(opts.out, picked.syncFrame?.token ?? null),
  };
}
