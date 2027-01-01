export { applyBundleCutover, assertBundleVaultSecretsResolvable, resolveQueuedApply } from "./apply.wire.js";

export {
  buildBundleMetadata,
  bundleArtifactsWithSig,
  loadStagedBundle,
  materializeStagedBundle,
  signStagedBundle,
  stageArchiveToDir,
  verifyHydratedBundleDir,
  verifyReproveAndSignBundle,
  verifyStagedBundleSignature,
} from "./bundle.wire.js";

export type { BundleManifestFile, BundleManifestV2, BundleSigFile } from "@capcli/engine";
export type { TrustBundleFilesInput } from "./bundle-trust.wire.js";
export {
  assertUnsignedBundleAllowed,
  resolveBundlePublicKeyPin,
  resolveBundleTrust,
  signBundleFiles,
  verifyBundleFiles,
} from "./bundle-trust.wire.js";
export { commitStagedBundleCutover } from "./cutover.wire.js";
export type { BundleSwapCallback } from "./cutover.wire.js";
export { fetchAndSyncOpenApiResource, syncOpenApiResource } from "./openapi.wire.js";
export {
  countPendingAppliesForRoot,
  getPendingApply,
  insertPendingApply,
  listPendingApplies,
  transitionPendingApply,
} from "./pending-apply.wire.js";

export type { ContractsAudience } from "./contracts-dts.core.js";
export { emitContractsDtsCore } from "./contracts-dts.core.js";
export type { ModuleDigestEntry } from "./modules.core.js";
export { computeModuleDigestCore } from "./modules.core.js";
export { createScenarioHarness } from "./scenario-run.wire.js";
export { recordDenialAndCheckThrash } from "./thrash.wire.js";
export type {
  ExtractedBundleArtifacts,
  ScenarioHarnessArtifacts,
  ScenarioRunOutcome,
  SignedStagedBundle,
  StagedCellModuleEntry,
  ThrashCheckResult,
} from "./verify.types.js";
export { verifySystemArchive } from "./verify-run.wire.js";
