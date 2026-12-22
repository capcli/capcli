import type { TransportCapabilities } from "@dyffr/contracts";
import {
  invokeRpcSocketAdapter,
  isPathInsideDirAdapter,
  listDirAdapter,
  pathExistsAdapter,
  probeUnixSocketAdapter,
  readStdinLinesAdapter,
  readStdinTextAdapter,
  registerCliEntrypointAdapter,
  relativePathAdapter,
  relativizeWorkspacePathAdapter,
  removePathAdapter,
  resolvePathAdapter,
  resolveWorkspaceDirAdapter,
  stringWidthAdapter,
  writeAtomicBytesAdapter,
  writeConfinedClientFileAdapter,
  writeSecretFileAdapter,
  writeStderrPayloadAdapter,
  writeStdoutFrameAdapter,
} from "./adapter-exports.wire.js";
import {
  TRANSPORT_CAPABILITIES,
  acceptedFlagsForVerbCore,
  assertBlobMimeMatchesCore,
  assertJcsObjectCore,
  assertMirrorUriCore,
  assertTokenCageCore,
  buildCliHelpTextCore,
  buildDivergenceConflictCore,
  buildTransportCommandsCore,
  buildTransportOkResultCore,
  buildWireTransportEnvelopeCore,
  classifyErrorInstanceCore,
  decodeTransportResultCore,
  didYouMeanCore,
  encodeTransportResultCore,
  extractCapcliShellArgsCore,
  formatCapsResultCore,
  formatControlResultCore,
  formatDriftCore,
  formatDryRunCore,
  formatInspectCellCore,
  formatInspectCorrCore,
  formatInspectResourceCore,
  formatInspectSessionCore,
  formatInspectTurnCore,
  formatSurfaceResultCore,
  formatVerifyCore,
  hasRequestedOutFileCore,
  isAgentHarnessEnvCore,
  mapTransportFailureCore,
  mapViewSigCodeCore,
  mapWaitFailureCore,
  normalizeBindAddrCore,
  normalizeRpcAddrCore,
  parseMcpHttpAddrCore,
  parseMetaActionCore,
  pickJsonFieldCore,
  rejectBannedFlagsCore,
  renderInstanceConfigCore,
  renderRootConfigCore,
  renderScaffoldFromCorrCore,
  renderScaffoldTargetCore,
  renderWorkspaceManifestCore,
  renderWorktreeTsconfigCore,
  resolveEffectiveTtyCore,
  resolveSessionIdCore,
  resolveStateDirCore,
  rpcTlsOptionsFromWireCore,
  scanOutputFormatCore,
  suggestionSuffixCore,
  universalFlagAllowedCore,
  validateShellArgsCore,
  validateUpTlsCore,
  wantsVersionCore,
} from "./client-exports.wire.js";

export const suggestionSuffix = (...args: Parameters<typeof suggestionSuffixCore>): ReturnType<typeof suggestionSuffixCore> =>
  suggestionSuffixCore(...args);
export const didYouMean = (...args: Parameters<typeof didYouMeanCore>): ReturnType<typeof didYouMeanCore> => didYouMeanCore(...args);
export const normalizeRpcAddr = (...args: Parameters<typeof normalizeRpcAddrCore>): ReturnType<typeof normalizeRpcAddrCore> =>
  normalizeRpcAddrCore(...args);
export const normalizeBindAddr = (...args: Parameters<typeof normalizeBindAddrCore>): ReturnType<typeof normalizeBindAddrCore> =>
  normalizeBindAddrCore(...args);
export const assertMirrorUri = (...args: Parameters<typeof assertMirrorUriCore>): ReturnType<typeof assertMirrorUriCore> =>
  assertMirrorUriCore(...args);
export const universalFlagAllowed = (...args: Parameters<typeof universalFlagAllowedCore>): ReturnType<typeof universalFlagAllowedCore> =>
  universalFlagAllowedCore(...args);
export const acceptedFlagsForVerb = (...args: Parameters<typeof acceptedFlagsForVerbCore>): ReturnType<typeof acceptedFlagsForVerbCore> =>
  acceptedFlagsForVerbCore(...args);
export const buildCliHelpText = (...args: Parameters<typeof buildCliHelpTextCore>): ReturnType<typeof buildCliHelpTextCore> =>
  buildCliHelpTextCore(...args);
export const buildTransportCommands = (
  ...args: Parameters<typeof buildTransportCommandsCore>
): ReturnType<typeof buildTransportCommandsCore> => buildTransportCommandsCore(...args);
export const isAgentHarnessEnv = (...args: Parameters<typeof isAgentHarnessEnvCore>): ReturnType<typeof isAgentHarnessEnvCore> =>
  isAgentHarnessEnvCore(...args);
export const resolveEffectiveTty = (...args: Parameters<typeof resolveEffectiveTtyCore>): ReturnType<typeof resolveEffectiveTtyCore> =>
  resolveEffectiveTtyCore(...args);
export const resolveSessionId = (...args: Parameters<typeof resolveSessionIdCore>): ReturnType<typeof resolveSessionIdCore> =>
  resolveSessionIdCore(...args);
export const assertTokenCage = (...args: Parameters<typeof assertTokenCageCore>): ReturnType<typeof assertTokenCageCore> =>
  assertTokenCageCore(...args);
export const resolveStateDir = (...args: Parameters<typeof resolveStateDirCore>): ReturnType<typeof resolveStateDirCore> =>
  resolveStateDirCore(...args);
export const assertJcsObject = (...args: Parameters<typeof assertJcsObjectCore>): ReturnType<typeof assertJcsObjectCore> =>
  assertJcsObjectCore(...args);
export const hasRequestedOutFile = (...args: Parameters<typeof hasRequestedOutFileCore>): ReturnType<typeof hasRequestedOutFileCore> =>
  hasRequestedOutFileCore(...args);
export const pickJsonField = (...args: Parameters<typeof pickJsonFieldCore>): ReturnType<typeof pickJsonFieldCore> =>
  pickJsonFieldCore(...args);
export const mapViewSigCode = (...args: Parameters<typeof mapViewSigCodeCore>): ReturnType<typeof mapViewSigCodeCore> =>
  mapViewSigCodeCore(...args);
export const classifyErrorInstance = (
  ...args: Parameters<typeof classifyErrorInstanceCore>
): ReturnType<typeof classifyErrorInstanceCore> => classifyErrorInstanceCore(...args);
export const buildDivergenceConflict = (
  ...args: Parameters<typeof buildDivergenceConflictCore>
): ReturnType<typeof buildDivergenceConflictCore> => buildDivergenceConflictCore(...args);
export const mapTransportFailure = (...args: Parameters<typeof mapTransportFailureCore>): ReturnType<typeof mapTransportFailureCore> =>
  mapTransportFailureCore(...args);
export const buildTransportOkResult = (
  ...args: Parameters<typeof buildTransportOkResultCore>
): ReturnType<typeof buildTransportOkResultCore> => buildTransportOkResultCore(...args);
export const mapWaitFailure = (...args: Parameters<typeof mapWaitFailureCore>): ReturnType<typeof mapWaitFailureCore> =>
  mapWaitFailureCore(...args);
export const decodeTransportResult = (
  ...args: Parameters<typeof decodeTransportResultCore>
): ReturnType<typeof decodeTransportResultCore> => decodeTransportResultCore(...args);
export const buildWireTransportEnvelope = (
  ...args: Parameters<typeof buildWireTransportEnvelopeCore>
): ReturnType<typeof buildWireTransportEnvelopeCore> => buildWireTransportEnvelopeCore(...args);
export const encodeTransportResult = (
  ...args: Parameters<typeof encodeTransportResultCore>
): ReturnType<typeof encodeTransportResultCore> => encodeTransportResultCore(...args);
export const assertBlobMimeMatches = (
  ...args: Parameters<typeof assertBlobMimeMatchesCore>
): ReturnType<typeof assertBlobMimeMatchesCore> => assertBlobMimeMatchesCore(...args);
export const formatControlResult = (...args: Parameters<typeof formatControlResultCore>): ReturnType<typeof formatControlResultCore> =>
  formatControlResultCore(...args);
export const formatCapsResult = (...args: Parameters<typeof formatCapsResultCore>): ReturnType<typeof formatCapsResultCore> =>
  formatCapsResultCore(...args);
export const formatInspectCell = (...args: Parameters<typeof formatInspectCellCore>): ReturnType<typeof formatInspectCellCore> =>
  formatInspectCellCore(...args);
export const formatInspectTurn = (...args: Parameters<typeof formatInspectTurnCore>): ReturnType<typeof formatInspectTurnCore> =>
  formatInspectTurnCore(...args);
export const formatInspectSession = (...args: Parameters<typeof formatInspectSessionCore>): ReturnType<typeof formatInspectSessionCore> =>
  formatInspectSessionCore(...args);
export const formatInspectCorr = (...args: Parameters<typeof formatInspectCorrCore>): ReturnType<typeof formatInspectCorrCore> =>
  formatInspectCorrCore(...args);
export const formatInspectResource = (
  ...args: Parameters<typeof formatInspectResourceCore>
): ReturnType<typeof formatInspectResourceCore> => formatInspectResourceCore(...args);
export const formatDrift = (...args: Parameters<typeof formatDriftCore>): ReturnType<typeof formatDriftCore> => formatDriftCore(...args);
export const formatDryRun = (...args: Parameters<typeof formatDryRunCore>): ReturnType<typeof formatDryRunCore> =>
  formatDryRunCore(...args);
export const formatVerify = (...args: Parameters<typeof formatVerifyCore>): ReturnType<typeof formatVerifyCore> =>
  formatVerifyCore(...args);
export const formatSurfaceResult = (...args: Parameters<typeof formatSurfaceResultCore>): ReturnType<typeof formatSurfaceResultCore> =>
  formatSurfaceResultCore(...args);
export const renderRootConfig = (...args: Parameters<typeof renderRootConfigCore>): ReturnType<typeof renderRootConfigCore> =>
  renderRootConfigCore(...args);
export const renderWorkspaceManifest = (
  ...args: Parameters<typeof renderWorkspaceManifestCore>
): ReturnType<typeof renderWorkspaceManifestCore> => renderWorkspaceManifestCore(...args);
export const renderWorktreeTsconfig = (
  ...args: Parameters<typeof renderWorktreeTsconfigCore>
): ReturnType<typeof renderWorktreeTsconfigCore> => renderWorktreeTsconfigCore(...args);
export const renderScaffoldFromCorr = (
  ...args: Parameters<typeof renderScaffoldFromCorrCore>
): ReturnType<typeof renderScaffoldFromCorrCore> => renderScaffoldFromCorrCore(...args);
export const renderScaffoldTarget = (...args: Parameters<typeof renderScaffoldTargetCore>): ReturnType<typeof renderScaffoldTargetCore> =>
  renderScaffoldTargetCore(...args);
export const renderInstanceConfig = (...args: Parameters<typeof renderInstanceConfigCore>): ReturnType<typeof renderInstanceConfigCore> =>
  renderInstanceConfigCore(...args);
export const extractCapcliShellArgs = (
  ...args: Parameters<typeof extractCapcliShellArgsCore>
): ReturnType<typeof extractCapcliShellArgsCore> => extractCapcliShellArgsCore(...args);
export const parseMcpHttpAddr = (...args: Parameters<typeof parseMcpHttpAddrCore>): ReturnType<typeof parseMcpHttpAddrCore> =>
  parseMcpHttpAddrCore(...args);
export const rejectBannedFlags = (...args: Parameters<typeof rejectBannedFlagsCore>): ReturnType<typeof rejectBannedFlagsCore> =>
  rejectBannedFlagsCore(...args);
export const scanOutputFormat = (...args: Parameters<typeof scanOutputFormatCore>): ReturnType<typeof scanOutputFormatCore> =>
  scanOutputFormatCore(...args);
export const wantsVersion = (...args: Parameters<typeof wantsVersionCore>): ReturnType<typeof wantsVersionCore> =>
  wantsVersionCore(...args);
export const validateShellArgs = (...args: Parameters<typeof validateShellArgsCore>): ReturnType<typeof validateShellArgsCore> =>
  validateShellArgsCore(...args);
export const parseMetaAction = (...args: Parameters<typeof parseMetaActionCore>): ReturnType<typeof parseMetaActionCore> =>
  parseMetaActionCore(...args);
export const rpcTlsOptionsFromWire = (
  ...args: Parameters<typeof rpcTlsOptionsFromWireCore>
): ReturnType<typeof rpcTlsOptionsFromWireCore> => rpcTlsOptionsFromWireCore(...args);
export const validateUpTls = (...args: Parameters<typeof validateUpTlsCore>): ReturnType<typeof validateUpTlsCore> =>
  validateUpTlsCore(...args);
export const stringWidth = (...args: Parameters<typeof stringWidthAdapter>): ReturnType<typeof stringWidthAdapter> =>
  stringWidthAdapter(...args);
export const writeStdoutFrame = (...args: Parameters<typeof writeStdoutFrameAdapter>): ReturnType<typeof writeStdoutFrameAdapter> =>
  writeStdoutFrameAdapter(...args);
export const writeStderrPayload = (...args: Parameters<typeof writeStderrPayloadAdapter>): ReturnType<typeof writeStderrPayloadAdapter> =>
  writeStderrPayloadAdapter(...args);
export const registerCliEntrypoint = (
  ...args: Parameters<typeof registerCliEntrypointAdapter>
): ReturnType<typeof registerCliEntrypointAdapter> => registerCliEntrypointAdapter(...args);
export const readStdinText = (...args: Parameters<typeof readStdinTextAdapter>): ReturnType<typeof readStdinTextAdapter> =>
  readStdinTextAdapter(...args);
export const resolveWorkspaceDir = (
  ...args: Parameters<typeof resolveWorkspaceDirAdapter>
): ReturnType<typeof resolveWorkspaceDirAdapter> => resolveWorkspaceDirAdapter(...args);
export const resolvePath = (...args: Parameters<typeof resolvePathAdapter>): ReturnType<typeof resolvePathAdapter> =>
  resolvePathAdapter(...args);
export const pathExists = (...args: Parameters<typeof pathExistsAdapter>): ReturnType<typeof pathExistsAdapter> =>
  pathExistsAdapter(...args);
export const listDir = (...args: Parameters<typeof listDirAdapter>): ReturnType<typeof listDirAdapter> => listDirAdapter(...args);
export const removePath = (...args: Parameters<typeof removePathAdapter>): ReturnType<typeof removePathAdapter> =>
  removePathAdapter(...args);
export const isPathInsideDir = (...args: Parameters<typeof isPathInsideDirAdapter>): ReturnType<typeof isPathInsideDirAdapter> =>
  isPathInsideDirAdapter(...args);
export const relativePath = (...args: Parameters<typeof relativePathAdapter>): ReturnType<typeof relativePathAdapter> =>
  relativePathAdapter(...args);
export const readStdinLines = (...args: Parameters<typeof readStdinLinesAdapter>): ReturnType<typeof readStdinLinesAdapter> =>
  readStdinLinesAdapter(...args);
export const probeUnixSocket = (...args: Parameters<typeof probeUnixSocketAdapter>): ReturnType<typeof probeUnixSocketAdapter> =>
  probeUnixSocketAdapter(...args);
export const writeConfinedClientFile = (
  ...args: Parameters<typeof writeConfinedClientFileAdapter>
): ReturnType<typeof writeConfinedClientFileAdapter> => writeConfinedClientFileAdapter(...args);
export const invokeRpcSocket = (...args: Parameters<typeof invokeRpcSocketAdapter>): ReturnType<typeof invokeRpcSocketAdapter> =>
  invokeRpcSocketAdapter(...args);
export const relativizeWorkspacePath = (
  ...args: Parameters<typeof relativizeWorkspacePathAdapter>
): ReturnType<typeof relativizeWorkspacePathAdapter> => relativizeWorkspacePathAdapter(...args);
export const writeAtomicBytes = (...args: Parameters<typeof writeAtomicBytesAdapter>): ReturnType<typeof writeAtomicBytesAdapter> =>
  writeAtomicBytesAdapter(...args);
export const writeSecretFile = (...args: Parameters<typeof writeSecretFileAdapter>): ReturnType<typeof writeSecretFileAdapter> =>
  writeSecretFileAdapter(...args);

export const TRANSPORT_CAPABILITIES_CORE: TransportCapabilities = { ...TRANSPORT_CAPABILITIES };
