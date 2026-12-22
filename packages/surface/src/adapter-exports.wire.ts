import { newTraceId, nowMsCli, readEnvMap, readEnvVar, readHostUid, registerShutdownHook } from "./runtime.wire.js";
import {
  acceptedFlagsForVerb,
  assertInspectFlagApplicability,
  assertJcsObject,
  assertMirrorUri,
  assertSyncFlagsAllowed,
  assertTokenCage,
  buildCliHelpText,
  buildDivergenceConflict,
  buildParsedCommandFromTransport,
  buildSyncDbConfig,
  buildTransportCommands,
  buildTransportOkResult,
  buildWireTransportEnvelope,
  classifyErrorInstance,
  decodeBase64Surface,
  decodeTransportInput,
  decodeTransportResult,
  encodeBase64BytesSurface,
  enforceHeadlessBudget,
  fileExistsSurface,
  hasRequestedOutFile,
  isAgentHarnessEnv,
  mapTransportFailure,
  mapViewSigCode,
  materializeEmbeddedSdk,
  materializeWorktreeSdkSurface,
  normalizeBindAddr,
  normalizeRpcAddr,
  normalizeTurnsLimit,
  parseWithinDurationMs,
  pickJsonField,
  readExportedBundleDirSurface,
  readFileBytesSurface,
  readLatestBundleDirSurface,
  readOptionalTextFile,
  readPayloadFileSafeSurface,
  readWorktreeBlobSafe,
  renderSkillMd,
  resolveCanonicalPathSurface,
  resolveEffectiveTty,
  resolveMirrorUri,
  resolveSessionId,
  resolveStateDir,
  suggestionSuffix,
  toJcsObject,
  walkWorktreeEntriesSurface,
  writeBinaryFileSurface,
  writeTextFile,
} from "./surface-exports.wire.js";

export function buildDivergenceConflictCore(
  ...args: Parameters<typeof buildDivergenceConflict>
): ReturnType<typeof buildDivergenceConflict> {
  return buildDivergenceConflict(...args);
}
export function buildTransportOkResultCore(...args: Parameters<typeof buildTransportOkResult>): ReturnType<typeof buildTransportOkResult> {
  return buildTransportOkResult(...args);
}
export function classifyErrorInstanceCore(...args: Parameters<typeof classifyErrorInstance>): ReturnType<typeof classifyErrorInstance> {
  return classifyErrorInstance(...args);
}
export function mapTransportFailureCore(...args: Parameters<typeof mapTransportFailure>): ReturnType<typeof mapTransportFailure> {
  return mapTransportFailure(...args);
}
export function mapViewSigCodeCore(...args: Parameters<typeof mapViewSigCode>): ReturnType<typeof mapViewSigCode> {
  return mapViewSigCode(...args);
}
export function assertInspectFlagApplicabilityCore(
  ...args: Parameters<typeof assertInspectFlagApplicability>
): ReturnType<typeof assertInspectFlagApplicability> {
  return assertInspectFlagApplicability(...args);
}
export function assertSyncFlagsAllowedCore(...args: Parameters<typeof assertSyncFlagsAllowed>): ReturnType<typeof assertSyncFlagsAllowed> {
  return assertSyncFlagsAllowed(...args);
}
export function assertTokenCageCore(...args: Parameters<typeof assertTokenCage>): ReturnType<typeof assertTokenCage> {
  return assertTokenCage(...args);
}
export function buildTransportCommandsCore(...args: Parameters<typeof buildTransportCommands>): ReturnType<typeof buildTransportCommands> {
  return buildTransportCommands(...args);
}
export function isAgentHarnessEnvCore(...args: Parameters<typeof isAgentHarnessEnv>): ReturnType<typeof isAgentHarnessEnv> {
  return isAgentHarnessEnv(...args);
}
export function normalizeTurnsLimitCore(...args: Parameters<typeof normalizeTurnsLimit>): ReturnType<typeof normalizeTurnsLimit> {
  return normalizeTurnsLimit(...args);
}
export function parseWithinDurationMsCore(...args: Parameters<typeof parseWithinDurationMs>): ReturnType<typeof parseWithinDurationMs> {
  return parseWithinDurationMs(...args);
}
export function resolveEffectiveTtyCore(...args: Parameters<typeof resolveEffectiveTty>): ReturnType<typeof resolveEffectiveTty> {
  return resolveEffectiveTty(...args);
}
export function resolveMirrorUriCore(...args: Parameters<typeof resolveMirrorUri>): ReturnType<typeof resolveMirrorUri> {
  return resolveMirrorUri(...args);
}
export function resolveSessionIdCore(...args: Parameters<typeof resolveSessionId>): ReturnType<typeof resolveSessionId> {
  return resolveSessionId(...args);
}
export function pickJsonFieldCore(...args: Parameters<typeof pickJsonField>): ReturnType<typeof pickJsonField> {
  return pickJsonField(...args);
}
export function toJcsObjectCore(...args: Parameters<typeof toJcsObject>): ReturnType<typeof toJcsObject> {
  return toJcsObject(...args);
}
export function assertJcsObjectCore(...args: Parameters<typeof assertJcsObject>): ReturnType<typeof assertJcsObject> {
  return assertJcsObject(...args);
}
export function buildSyncDbConfigCore(...args: Parameters<typeof buildSyncDbConfig>): ReturnType<typeof buildSyncDbConfig> {
  return buildSyncDbConfig(...args);
}
export function decodeTransportInputCore(...args: Parameters<typeof decodeTransportInput>): ReturnType<typeof decodeTransportInput> {
  return decodeTransportInput(...args);
}
export function enforceHeadlessBudgetCore(...args: Parameters<typeof enforceHeadlessBudget>): ReturnType<typeof enforceHeadlessBudget> {
  return enforceHeadlessBudget(...args);
}
export function hasRequestedOutFileCore(...args: Parameters<typeof hasRequestedOutFile>): ReturnType<typeof hasRequestedOutFile> {
  return hasRequestedOutFile(...args);
}
export function resolveStateDirCore(...args: Parameters<typeof resolveStateDir>): ReturnType<typeof resolveStateDir> {
  return resolveStateDir(...args);
}
export function buildParsedCommandFromTransportCore(
  ...args: Parameters<typeof buildParsedCommandFromTransport>
): ReturnType<typeof buildParsedCommandFromTransport> {
  return buildParsedCommandFromTransport(...args);
}
export function buildWireTransportEnvelopeCore(
  ...args: Parameters<typeof buildWireTransportEnvelope>
): ReturnType<typeof buildWireTransportEnvelope> {
  return buildWireTransportEnvelope(...args);
}
export function decodeTransportResultCore(...args: Parameters<typeof decodeTransportResult>): ReturnType<typeof decodeTransportResult> {
  return decodeTransportResult(...args);
}
export function renderSkillMdCore(...args: Parameters<typeof renderSkillMd>): ReturnType<typeof renderSkillMd> {
  return renderSkillMd(...args);
}
export function buildCliHelpTextCore(...args: Parameters<typeof buildCliHelpText>): ReturnType<typeof buildCliHelpText> {
  return buildCliHelpText(...args);
}
export function acceptedFlagsForVerbCore(...args: Parameters<typeof acceptedFlagsForVerb>): ReturnType<typeof acceptedFlagsForVerb> {
  return acceptedFlagsForVerb(...args);
}
export function suggestionSuffixCore(...args: Parameters<typeof suggestionSuffix>): ReturnType<typeof suggestionSuffix> {
  return suggestionSuffix(...args);
}
export function normalizeRpcAddrCore(...args: Parameters<typeof normalizeRpcAddr>): ReturnType<typeof normalizeRpcAddr> {
  return normalizeRpcAddr(...args);
}
export function normalizeBindAddrCore(...args: Parameters<typeof normalizeBindAddr>): ReturnType<typeof normalizeBindAddr> {
  return normalizeBindAddr(...args);
}
export function assertMirrorUriCore(...args: Parameters<typeof assertMirrorUri>): ReturnType<typeof assertMirrorUri> {
  return assertMirrorUri(...args);
}
export function decodeBase64(...args: Parameters<typeof decodeBase64Surface>): ReturnType<typeof decodeBase64Surface> {
  return decodeBase64Surface(...args);
}
export function encodeBase64Bytes(...args: Parameters<typeof encodeBase64BytesSurface>): ReturnType<typeof encodeBase64BytesSurface> {
  return encodeBase64BytesSurface(...args);
}
export function fileExistsAdapter(...args: Parameters<typeof fileExistsSurface>): ReturnType<typeof fileExistsSurface> {
  return fileExistsSurface(...args);
}
export function materializeEmbeddedSdkAdapter(
  ...args: Parameters<typeof materializeEmbeddedSdk>
): ReturnType<typeof materializeEmbeddedSdk> {
  return materializeEmbeddedSdk(...args);
}
export function materializeWorktreeSdk(
  ...args: Parameters<typeof materializeWorktreeSdkSurface>
): ReturnType<typeof materializeWorktreeSdkSurface> {
  return materializeWorktreeSdkSurface(...args);
}
export function readExportedBundleDirAdapter(
  ...args: Parameters<typeof readExportedBundleDirSurface>
): ReturnType<typeof readExportedBundleDirSurface> {
  return readExportedBundleDirSurface(...args);
}
export function readLatestBundleDirAdapter(
  ...args: Parameters<typeof readLatestBundleDirSurface>
): ReturnType<typeof readLatestBundleDirSurface> {
  return readLatestBundleDirSurface(...args);
}
export function readOptionalTextFileAdapter(...args: Parameters<typeof readOptionalTextFile>): ReturnType<typeof readOptionalTextFile> {
  return readOptionalTextFile(...args);
}
export function readPayloadFileSafeAdapter(
  ...args: Parameters<typeof readPayloadFileSafeSurface>
): ReturnType<typeof readPayloadFileSafeSurface> {
  return readPayloadFileSafeSurface(...args);
}
export function readFileBytesAdapter(...args: Parameters<typeof readFileBytesSurface>): ReturnType<typeof readFileBytesSurface> {
  return readFileBytesSurface(...args);
}
export function readWorktreeBlobSafeAdapter(...args: Parameters<typeof readWorktreeBlobSafe>): ReturnType<typeof readWorktreeBlobSafe> {
  return readWorktreeBlobSafe(...args);
}
export function resolveCanonicalPathAdapter(
  ...args: Parameters<typeof resolveCanonicalPathSurface>
): ReturnType<typeof resolveCanonicalPathSurface> {
  return resolveCanonicalPathSurface(...args);
}
export function walkWorktreeEntriesAdapter(
  ...args: Parameters<typeof walkWorktreeEntriesSurface>
): ReturnType<typeof walkWorktreeEntriesSurface> {
  return walkWorktreeEntriesSurface(...args);
}
export function writeBinaryFileAdapter(...args: Parameters<typeof writeBinaryFileSurface>): ReturnType<typeof writeBinaryFileSurface> {
  return writeBinaryFileSurface(...args);
}
export function writeTextFileAdapter(...args: Parameters<typeof writeTextFile>): ReturnType<typeof writeTextFile> {
  return writeTextFile(...args);
}
export function newTraceIdAdapter(...args: Parameters<typeof newTraceId>): ReturnType<typeof newTraceId> {
  return newTraceId(...args);
}
export function nowMsCliAdapter(...args: Parameters<typeof nowMsCli>): ReturnType<typeof nowMsCli> {
  return nowMsCli(...args);
}
export function readEnvMapAdapter(...args: Parameters<typeof readEnvMap>): ReturnType<typeof readEnvMap> {
  return readEnvMap(...args);
}
export function readEnvVarAdapter(...args: Parameters<typeof readEnvVar>): ReturnType<typeof readEnvVar> {
  return readEnvVar(...args);
}
export function readHostUidAdapter(...args: Parameters<typeof readHostUid>): ReturnType<typeof readHostUid> {
  return readHostUid(...args);
}
export function registerShutdownHookAdapter(...args: Parameters<typeof registerShutdownHook>): ReturnType<typeof registerShutdownHook> {
  return registerShutdownHook(...args);
}
