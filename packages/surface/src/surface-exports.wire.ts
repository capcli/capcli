import type { TransportCapabilities } from "@dyffr/contracts";
import { assertMirrorUriCore, normalizeBindAddrCore, normalizeRpcAddrCore, suggestionSuffixCore } from "./args.core.js";
import { assertBlobMimeMatchesCore } from "./blob-mime.core.js";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core.js";
import {
  buildDivergenceConflictCore,
  buildTransportOkResultCore,
  classifyErrorInstanceCore,
  mapTransportFailureCore,
  mapViewSigCodeCore,
} from "./error-map.core.js";
import { readExportedBundleDirAdapter, readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import {
  decodeBase64,
  encodeBase64Bytes,
  fileExistsAdapter,
  materializeEmbeddedSdkAdapter,
  materializeWorktreeSdk,
  readFileBytesAdapter,
  readOptionalTextFileAdapter,
  readPayloadFileSafeAdapter,
  readWorktreeBlobSafeAdapter,
  resolveCanonicalPathAdapter,
  sha256BytesAdapter,
  walkWorktreeEntriesAdapter,
  writeBinaryFileAdapter,
  writeTextFileAdapter,
} from "./fs.adapter.js";
import { acceptedFlagsForVerbCore, buildCliHelpTextCore } from "./help.core.js";
import { pickJsonFieldCore, toJcsObjectCore } from "./jcs-payload.core.js";
import { buildWireTransportEnvelopeCore, decodeTransportResultCore } from "./rpc-codec.core.js";
import { renderSkillMdCore } from "./skill.core.js";
import {
  assertInspectFlagApplicabilityCore,
  assertSyncFlagsAllowedCore,
  assertTokenCageCore,
  buildTransportCommandsCore,
  isAgentHarnessEnvCore,
  normalizeTurnsLimitCore,
  parseWithinDurationMsCore,
  resolveEffectiveTtyCore,
  resolveMirrorUriCore,
  resolveSessionIdCore,
} from "./surface-policy.core.js";
import {
  assertJcsObjectCore,
  buildSyncDbConfigCore,
  decodeTransportInputCore,
  enforceHeadlessBudgetCore,
  hasRequestedOutFileCore,
  resolveStateDirCore,
} from "./sync-options.core.js";

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };

export function assertTokenCage(...args: Parameters<typeof assertTokenCageCore>): ReturnType<typeof assertTokenCageCore> {
  return assertTokenCageCore(...args);
}
export function buildTransportCommands(
  ...args: Parameters<typeof buildTransportCommandsCore>
): ReturnType<typeof buildTransportCommandsCore> {
  return buildTransportCommandsCore(...args);
}
export function isAgentHarnessEnv(...args: Parameters<typeof isAgentHarnessEnvCore>): ReturnType<typeof isAgentHarnessEnvCore> {
  return isAgentHarnessEnvCore(...args);
}
export function resolveEffectiveTty(...args: Parameters<typeof resolveEffectiveTtyCore>): ReturnType<typeof resolveEffectiveTtyCore> {
  return resolveEffectiveTtyCore(...args);
}
export function resolveSessionId(...args: Parameters<typeof resolveSessionIdCore>): ReturnType<typeof resolveSessionIdCore> {
  return resolveSessionIdCore(...args);
}
export function buildParsedCommandFromTransport(
  ...args: Parameters<typeof buildParsedCommandFromTransportCore>
): ReturnType<typeof buildParsedCommandFromTransportCore> {
  return buildParsedCommandFromTransportCore(...args);
}
export function pickJsonField(...args: Parameters<typeof pickJsonFieldCore>): ReturnType<typeof pickJsonFieldCore> {
  return pickJsonFieldCore(...args);
}
export function assertJcsObject(...args: Parameters<typeof assertJcsObjectCore>): ReturnType<typeof assertJcsObjectCore> {
  return assertJcsObjectCore(...args);
}
export function buildSyncDbConfig(...args: Parameters<typeof buildSyncDbConfigCore>): ReturnType<typeof buildSyncDbConfigCore> {
  return buildSyncDbConfigCore(...args);
}
export function decodeTransportInput(...args: Parameters<typeof decodeTransportInputCore>): ReturnType<typeof decodeTransportInputCore> {
  return decodeTransportInputCore(...args);
}
export function enforceHeadlessBudget(...args: Parameters<typeof enforceHeadlessBudgetCore>): ReturnType<typeof enforceHeadlessBudgetCore> {
  return enforceHeadlessBudgetCore(...args);
}
export function hasRequestedOutFile(...args: Parameters<typeof hasRequestedOutFileCore>): ReturnType<typeof hasRequestedOutFileCore> {
  return hasRequestedOutFileCore(...args);
}
export function resolveStateDir(...args: Parameters<typeof resolveStateDirCore>): ReturnType<typeof resolveStateDirCore> {
  return resolveStateDirCore(...args);
}
export function buildWireTransportEnvelope(
  ...args: Parameters<typeof buildWireTransportEnvelopeCore>
): ReturnType<typeof buildWireTransportEnvelopeCore> {
  return buildWireTransportEnvelopeCore(...args);
}
export function decodeTransportResult(...args: Parameters<typeof decodeTransportResultCore>): ReturnType<typeof decodeTransportResultCore> {
  return decodeTransportResultCore(...args);
}
export function mapTransportFailure(...args: Parameters<typeof mapTransportFailureCore>): ReturnType<typeof mapTransportFailureCore> {
  return mapTransportFailureCore(...args);
}
export function renderSkillMd(...args: Parameters<typeof renderSkillMdCore>): ReturnType<typeof renderSkillMdCore> {
  return renderSkillMdCore(...args);
}
export function decodeBase64Surface(...args: Parameters<typeof decodeBase64>): ReturnType<typeof decodeBase64> {
  return decodeBase64(...args);
}
export function encodeBase64BytesSurface(...args: Parameters<typeof encodeBase64Bytes>): ReturnType<typeof encodeBase64Bytes> {
  return encodeBase64Bytes(...args);
}
export function fileExistsSurface(...args: Parameters<typeof fileExistsAdapter>): ReturnType<typeof fileExistsAdapter> {
  return fileExistsAdapter(...args);
}
export function materializeEmbeddedSdk(
  ...args: Parameters<typeof materializeEmbeddedSdkAdapter>
): ReturnType<typeof materializeEmbeddedSdkAdapter> {
  return materializeEmbeddedSdkAdapter(...args);
}
export function materializeWorktreeSdkSurface(
  ...args: Parameters<typeof materializeWorktreeSdk>
): ReturnType<typeof materializeWorktreeSdk> {
  return materializeWorktreeSdk(...args);
}
export function readFileBytesSurface(...args: Parameters<typeof readFileBytesAdapter>): ReturnType<typeof readFileBytesAdapter> {
  return readFileBytesAdapter(...args);
}
export function readOptionalTextFile(
  ...args: Parameters<typeof readOptionalTextFileAdapter>
): ReturnType<typeof readOptionalTextFileAdapter> {
  return readOptionalTextFileAdapter(...args);
}
export function readWorktreeBlobSafe(
  ...args: Parameters<typeof readWorktreeBlobSafeAdapter>
): ReturnType<typeof readWorktreeBlobSafeAdapter> {
  return readWorktreeBlobSafeAdapter(...args);
}
export function writeTextFile(...args: Parameters<typeof writeTextFileAdapter>): ReturnType<typeof writeTextFileAdapter> {
  return writeTextFileAdapter(...args);
}
export function buildCliHelpText(...args: Parameters<typeof buildCliHelpTextCore>): ReturnType<typeof buildCliHelpTextCore> {
  return buildCliHelpTextCore(...args);
}
export function acceptedFlagsForVerb(...args: Parameters<typeof acceptedFlagsForVerbCore>): ReturnType<typeof acceptedFlagsForVerbCore> {
  return acceptedFlagsForVerbCore(...args);
}
export function suggestionSuffix(...args: Parameters<typeof suggestionSuffixCore>): ReturnType<typeof suggestionSuffixCore> {
  return suggestionSuffixCore(...args);
}
export function normalizeRpcAddr(...args: Parameters<typeof normalizeRpcAddrCore>): ReturnType<typeof normalizeRpcAddrCore> {
  return normalizeRpcAddrCore(...args);
}
export function normalizeBindAddr(...args: Parameters<typeof normalizeBindAddrCore>): ReturnType<typeof normalizeBindAddrCore> {
  return normalizeBindAddrCore(...args);
}
export function assertMirrorUri(...args: Parameters<typeof assertMirrorUriCore>): ReturnType<typeof assertMirrorUriCore> {
  return assertMirrorUriCore(...args);
}
export function assertBlobMimeMatches(...args: Parameters<typeof assertBlobMimeMatchesCore>): ReturnType<typeof assertBlobMimeMatchesCore> {
  return assertBlobMimeMatchesCore(...args);
}
export function sha256BytesSurface(...args: Parameters<typeof sha256BytesAdapter>): ReturnType<typeof sha256BytesAdapter> {
  return sha256BytesAdapter(...args);
}
export function buildDivergenceConflict(
  ...args: Parameters<typeof buildDivergenceConflictCore>
): ReturnType<typeof buildDivergenceConflictCore> {
  return buildDivergenceConflictCore(...args);
}
export function buildTransportOkResult(
  ...args: Parameters<typeof buildTransportOkResultCore>
): ReturnType<typeof buildTransportOkResultCore> {
  return buildTransportOkResultCore(...args);
}
export function classifyErrorInstance(...args: Parameters<typeof classifyErrorInstanceCore>): ReturnType<typeof classifyErrorInstanceCore> {
  return classifyErrorInstanceCore(...args);
}
export function mapViewSigCode(...args: Parameters<typeof mapViewSigCodeCore>): ReturnType<typeof mapViewSigCodeCore> {
  return mapViewSigCodeCore(...args);
}
export function assertInspectFlagApplicability(
  ...args: Parameters<typeof assertInspectFlagApplicabilityCore>
): ReturnType<typeof assertInspectFlagApplicabilityCore> {
  return assertInspectFlagApplicabilityCore(...args);
}
export function assertSyncFlagsAllowed(
  ...args: Parameters<typeof assertSyncFlagsAllowedCore>
): ReturnType<typeof assertSyncFlagsAllowedCore> {
  return assertSyncFlagsAllowedCore(...args);
}
export function normalizeTurnsLimit(...args: Parameters<typeof normalizeTurnsLimitCore>): ReturnType<typeof normalizeTurnsLimitCore> {
  return normalizeTurnsLimitCore(...args);
}
export function parseWithinDurationMs(...args: Parameters<typeof parseWithinDurationMsCore>): ReturnType<typeof parseWithinDurationMsCore> {
  return parseWithinDurationMsCore(...args);
}
export function resolveMirrorUri(...args: Parameters<typeof resolveMirrorUriCore>): ReturnType<typeof resolveMirrorUriCore> {
  return resolveMirrorUriCore(...args);
}
export function toJcsObject(...args: Parameters<typeof toJcsObjectCore>): ReturnType<typeof toJcsObjectCore> {
  return toJcsObjectCore(...args);
}
export function readExportedBundleDirSurface(
  ...args: Parameters<typeof readExportedBundleDirAdapter>
): ReturnType<typeof readExportedBundleDirAdapter> {
  return readExportedBundleDirAdapter(...args);
}
export function readLatestBundleDirSurface(
  ...args: Parameters<typeof readLatestBundleDirAdapter>
): ReturnType<typeof readLatestBundleDirAdapter> {
  return readLatestBundleDirAdapter(...args);
}
export function readPayloadFileSafeSurface(
  ...args: Parameters<typeof readPayloadFileSafeAdapter>
): ReturnType<typeof readPayloadFileSafeAdapter> {
  return readPayloadFileSafeAdapter(...args);
}
export function resolveCanonicalPathSurface(
  ...args: Parameters<typeof resolveCanonicalPathAdapter>
): ReturnType<typeof resolveCanonicalPathAdapter> {
  return resolveCanonicalPathAdapter(...args);
}
export function walkWorktreeEntriesSurface(
  ...args: Parameters<typeof walkWorktreeEntriesAdapter>
): ReturnType<typeof walkWorktreeEntriesAdapter> {
  return walkWorktreeEntriesAdapter(...args);
}
export function writeBinaryFileSurface(...args: Parameters<typeof writeBinaryFileAdapter>): ReturnType<typeof writeBinaryFileAdapter> {
  return writeBinaryFileAdapter(...args);
}
