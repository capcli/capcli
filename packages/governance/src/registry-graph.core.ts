import type { Diagnostic, StagedBundleArtifact } from "@capcli/protocol";
import { checkFixturesCore, checkPartitionAndIndexesCore } from "./graph-fixtures.core.js";
import { checkPrefetchParamsCore, checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./graph-refs.core.js";
import { checkInternalSendersCore, checkRightsVsSendsCore } from "./graph-security.core.js";

export const checkRegistryGraphDiagsCore = (
  staged: StagedBundleArtifact,
  sliceCell?: string,
  inferredRights: Readonly<Record<string, readonly string[]>> = {},
): readonly Diagnostic[] => [
  ...checkRefReachabilityCore(staged.registry, sliceCell !== undefined),
  ...detectNearDuplicateCellsCore(staged.registry),
  ...checkInternalSendersCore(staged.registry),
  ...checkPrefetchParamsCore(staged.registry),
  ...checkRightsVsSendsCore(staged.registry, inferredRights),
  ...checkFixturesCore(staged.registry),
  ...checkPartitionAndIndexesCore(staged.registry),
];
