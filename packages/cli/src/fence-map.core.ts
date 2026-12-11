import { UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";

export function injectFenceColsCore(
  _requestedFields: readonly string[] | undefined,
  _fenceCols: readonly string[],
): readonly string[] | undefined {
  throw new UnimplementedError("fenceMap.injectFenceCols");
}

export function lowerIfStateToViewFenceCore(
  _ifStateToken: string,
  _viewId: string,
  _scopeKey: string,
  _cachedResultSha256: string,
  _cachedBundleSha: string,
  _activeBundleSha: string | null,
  _requestedFields?: readonly string[],
): ViewFenceSpec {
  throw new UnimplementedError("fenceMap.lowerIfState");
}
