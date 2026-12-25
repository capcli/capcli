import { type JcsObject, canonicalizeJcs, receiptOutFrame } from "@capcli/protocol";
import type { SharedCommandOptions, VerbResult } from "./surface.types.js";

/** Snapshot digest; caller injects runtime sha256Hex (no pure crypto variant). */
export function computeSnapshotSha(viewId: string, items: readonly JcsObject[], sha256Hex: (text: string) => string): string {
  return sha256Hex(canonicalizeJcs({ view: viewId, items }));
}

export function receiptOutResult(picked: VerbResult, opts: SharedCommandOptions, remote: boolean): VerbResult {
  if (remote || opts.out === undefined || opts.out.length === 0 || !picked.ok) return picked;
  return {
    ...picked,
    data: { out: opts.out },
    entities: undefined,
    presentation: undefined,
    syncFrame: receiptOutFrame(opts.out, picked.syncFrame?.token ?? null),
  };
}
