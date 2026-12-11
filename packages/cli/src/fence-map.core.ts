import { type JcsObject, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
import type { DyffrFramePayload, SyncCacheState } from "./surface.types";

export function openSyncCacheCore(_cacheDir: string): SyncCacheState {
  throw new UnimplementedError("syncCache.open");
}

export function lowerIfStateToViewFenceCore(
  _ifStateToken: string,
  _viewId: string,
  _scopeKey: string,
  _requestedFields?: readonly string[],
): ViewFenceSpec {
  throw new UnimplementedError("fenceMap.lowerIfState");
}

export function buildCompactSyncFrameCore(
  _cache: SyncCacheState,
  _viewId: string,
  _rows: readonly JcsObject[],
  _canonicalKey: string,
  _sinceToken?: string,
): DyffrFramePayload {
  throw new UnimplementedError("syncCache.buildFrame");
}
