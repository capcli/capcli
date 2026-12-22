import {
  assertInspectFlagApplicability,
  assertSyncFlagsAllowed,
  buildDivergenceConflict,
  buildTransportOkResult,
  classifyErrorInstance,
  mapViewSigCode,
  normalizeTurnsLimit,
  parseWithinDurationMs,
  resolveMirrorUri,
  toJcsObject,
} from "./bare-exports.wire.js";
import {
  acceptedFlagsForVerb,
  assertJcsObject,
  assertMirrorUri,
  assertTokenCage,
  buildCliHelpText,
  buildParsedCommandFromTransport,
  buildSyncDbConfig,
  buildTransportCommands,
  buildWireTransportEnvelope,
  decodeTransportInput,
  decodeTransportResult,
  enforceHeadlessBudget,
  hasRequestedOutFile,
  isAgentHarnessEnv,
  mapTransportFailure,
  normalizeBindAddr,
  normalizeRpcAddr,
  pickJsonField,
  renderSkillMd,
  resolveEffectiveTty,
  resolveSessionId,
  resolveStateDir,
  suggestionSuffix,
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
