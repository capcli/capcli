import type { Diagnostic, StagedBundleArtifact } from "@capcli/protocol";
import { checkRefReachabilityCore, detectNearDuplicateCellsCore } from "./graph-checks.core.js";
import { checkFixturesCore, checkPartitionAndIndexesCore } from "./graph-fixtures.core.js";
import { checkInternalSendersCore, checkPrefetchParamsCore, checkRightsVsSendsCore } from "./graph-verify.core.js";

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
