import type { TransportCapabilities } from "@dyffr/contracts";
import { assertMirrorUri, didYouMean, normalizeBindAddr, normalizeRpcAddr, suggestionSuffix, universalFlagAllowed } from "./addr.core.js";
import {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  writeClientOutputFile,
} from "./archive.wire.js";
import { validateShellArgs } from "./args.core.js";
import { assertBlobMimeMatches } from "./blob-mime.core.js";
import {
  buildDivergenceConflict,
  buildTransportOkResult,
  classifyErrorInstance,
  mapTransportFailure,
  mapViewSigCode,
  mapWaitFailure,
  toRpcErrorLine,
} from "./error-map.core.js";
import { rpcTlsOptionsFromWire, validateUpTls } from "./flag-values.core.js";
import { extractCapcliShellArgs, parseMcpHttpAddr, rejectBannedFlags, scanOutputFormat, wantsVersion } from "./flags.core.js";
import {
  formatCapsResult,
  formatControlResult,
  formatDrift,
  formatDryRun,
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
  formatSurfaceResult,
  formatVerify,
} from "./format.core.js";
import { acceptedFlagsForVerb, buildCliHelpText } from "./help.core.js";
import { parseMetaAction } from "./meta.core.js";
import {
  TRANSPORT_CAPABILITIES_CORE,
  assertJcsObject,
  assertTokenCage,
  buildTransportCommands,
  hasRequestedOutFile,
  isAgentHarnessEnv,
  pickJsonField,
  resolveEffectiveTty,
  resolveSessionId,
  resolveStateDir,
} from "./policy.core.js";
import { createRemoteTransportApp, invokeRpcControlVerb } from "./rpc-client.wire.js";
import { buildWireTransportEnvelope, decodeTransportResult, encodeTransportResult } from "./rpc-codec.core.js";
import { resolveRemoteEndpoint, resolveRpcEndpoint } from "./rpc-endpoint.wire.js";
import {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "./scaffold.core.js";

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { ...TRANSPORT_CAPABILITIES_CORE };

export const suggestionSuffixCore = (...args: Parameters<typeof suggestionSuffix>): ReturnType<typeof suggestionSuffix> =>
  suggestionSuffix(...args);
export const didYouMeanCore = (...args: Parameters<typeof didYouMean>): ReturnType<typeof didYouMean> => didYouMean(...args);
export const normalizeRpcAddrCore = (...args: Parameters<typeof normalizeRpcAddr>): ReturnType<typeof normalizeRpcAddr> =>
  normalizeRpcAddr(...args);
export const normalizeBindAddrCore = (...args: Parameters<typeof normalizeBindAddr>): ReturnType<typeof normalizeBindAddr> =>
  normalizeBindAddr(...args);
export const assertMirrorUriCore = (...args: Parameters<typeof assertMirrorUri>): ReturnType<typeof assertMirrorUri> =>
  assertMirrorUri(...args);
export const universalFlagAllowedCore = (...args: Parameters<typeof universalFlagAllowed>): ReturnType<typeof universalFlagAllowed> =>
  universalFlagAllowed(...args);
export const acceptedFlagsForVerbCore = (...args: Parameters<typeof acceptedFlagsForVerb>): ReturnType<typeof acceptedFlagsForVerb> =>
  acceptedFlagsForVerb(...args);
export const buildCliHelpTextCore = (...args: Parameters<typeof buildCliHelpText>): ReturnType<typeof buildCliHelpText> =>
  buildCliHelpText(...args);
export const buildTransportCommandsCore = (...args: Parameters<typeof buildTransportCommands>): ReturnType<typeof buildTransportCommands> =>
  buildTransportCommands(...args);
export const isAgentHarnessEnvCore = (...args: Parameters<typeof isAgentHarnessEnv>): ReturnType<typeof isAgentHarnessEnv> =>
  isAgentHarnessEnv(...args);
export const resolveEffectiveTtyCore = (...args: Parameters<typeof resolveEffectiveTty>): ReturnType<typeof resolveEffectiveTty> =>
  resolveEffectiveTty(...args);
export const resolveSessionIdCore = (...args: Parameters<typeof resolveSessionId>): ReturnType<typeof resolveSessionId> =>
  resolveSessionId(...args);
export const assertTokenCageCore = (...args: Parameters<typeof assertTokenCage>): ReturnType<typeof assertTokenCage> =>
  assertTokenCage(...args);
export const resolveStateDirCore = (...args: Parameters<typeof resolveStateDir>): ReturnType<typeof resolveStateDir> =>
  resolveStateDir(...args);
export const assertJcsObjectCore = (...args: Parameters<typeof assertJcsObject>): ReturnType<typeof assertJcsObject> =>
  assertJcsObject(...args);
export const hasRequestedOutFileCore = (...args: Parameters<typeof hasRequestedOutFile>): ReturnType<typeof hasRequestedOutFile> =>
  hasRequestedOutFile(...args);
export const pickJsonFieldCore = (...args: Parameters<typeof pickJsonField>): ReturnType<typeof pickJsonField> => pickJsonField(...args);
export const mapViewSigCodeCore = (...args: Parameters<typeof mapViewSigCode>): ReturnType<typeof mapViewSigCode> =>
  mapViewSigCode(...args);
export const classifyErrorInstanceCore = (...args: Parameters<typeof classifyErrorInstance>): ReturnType<typeof classifyErrorInstance> =>
  classifyErrorInstance(...args);
export const buildDivergenceConflictCore = (
  ...args: Parameters<typeof buildDivergenceConflict>
): ReturnType<typeof buildDivergenceConflict> => buildDivergenceConflict(...args);
export const mapTransportFailureCore = (...args: Parameters<typeof mapTransportFailure>): ReturnType<typeof mapTransportFailure> =>
  mapTransportFailure(...args);
export const buildTransportOkResultCore = (...args: Parameters<typeof buildTransportOkResult>): ReturnType<typeof buildTransportOkResult> =>
  buildTransportOkResult(...args);
export const mapWaitFailureCore = (...args: Parameters<typeof mapWaitFailure>): ReturnType<typeof mapWaitFailure> =>
  mapWaitFailure(...args);
export const decodeTransportResultCore = (...args: Parameters<typeof decodeTransportResult>): ReturnType<typeof decodeTransportResult> =>
  decodeTransportResult(...args);
export const buildWireTransportEnvelopeCore = (
  ...args: Parameters<typeof buildWireTransportEnvelope>
): ReturnType<typeof buildWireTransportEnvelope> => buildWireTransportEnvelope(...args);
export const encodeTransportResultCore = (...args: Parameters<typeof encodeTransportResult>): ReturnType<typeof encodeTransportResult> =>
  encodeTransportResult(...args);
export const assertBlobMimeMatchesCore = (...args: Parameters<typeof assertBlobMimeMatches>): ReturnType<typeof assertBlobMimeMatches> =>
  assertBlobMimeMatches(...args);
export const formatControlResultCore = (...args: Parameters<typeof formatControlResult>): ReturnType<typeof formatControlResult> =>
  formatControlResult(...args);
export const formatCapsResultCore = (...args: Parameters<typeof formatCapsResult>): ReturnType<typeof formatCapsResult> =>
  formatCapsResult(...args);
export const formatInspectCellCore = (...args: Parameters<typeof formatInspectCell>): ReturnType<typeof formatInspectCell> =>
  formatInspectCell(...args);
export const formatInspectTurnCore = (...args: Parameters<typeof formatInspectTurn>): ReturnType<typeof formatInspectTurn> =>
  formatInspectTurn(...args);
export const formatInspectSessionCore = (...args: Parameters<typeof formatInspectSession>): ReturnType<typeof formatInspectSession> =>
  formatInspectSession(...args);
export const formatInspectCorrCore = (...args: Parameters<typeof formatInspectCorr>): ReturnType<typeof formatInspectCorr> =>
  formatInspectCorr(...args);
export const formatInspectResourceCore = (...args: Parameters<typeof formatInspectResource>): ReturnType<typeof formatInspectResource> =>
  formatInspectResource(...args);
export const formatDriftCore = (...args: Parameters<typeof formatDrift>): ReturnType<typeof formatDrift> => formatDrift(...args);
export const formatDryRunCore = (...args: Parameters<typeof formatDryRun>): ReturnType<typeof formatDryRun> => formatDryRun(...args);
export const formatVerifyCore = (...args: Parameters<typeof formatVerify>): ReturnType<typeof formatVerify> => formatVerify(...args);
export const formatSurfaceResultCore = (...args: Parameters<typeof formatSurfaceResult>): ReturnType<typeof formatSurfaceResult> =>
  formatSurfaceResult(...args);
export const renderRootConfigCore = (...args: Parameters<typeof renderRootConfig>): ReturnType<typeof renderRootConfig> =>
  renderRootConfig(...args);
export const renderWorkspaceManifestCore = (
  ...args: Parameters<typeof renderWorkspaceManifest>
): ReturnType<typeof renderWorkspaceManifest> => renderWorkspaceManifest(...args);
export const renderWorktreeTsconfigCore = (...args: Parameters<typeof renderWorktreeTsconfig>): ReturnType<typeof renderWorktreeTsconfig> =>
  renderWorktreeTsconfig(...args);
export const renderScaffoldFromCorrCore = (...args: Parameters<typeof renderScaffoldFromCorr>): ReturnType<typeof renderScaffoldFromCorr> =>
  renderScaffoldFromCorr(...args);
export const renderScaffoldTargetCore = (...args: Parameters<typeof renderScaffoldTarget>): ReturnType<typeof renderScaffoldTarget> =>
  renderScaffoldTarget(...args);
export const renderInstanceConfigCore = (...args: Parameters<typeof renderInstanceConfig>): ReturnType<typeof renderInstanceConfig> =>
  renderInstanceConfig(...args);
export const extractCapcliShellArgsCore = (...args: Parameters<typeof extractCapcliShellArgs>): ReturnType<typeof extractCapcliShellArgs> =>
  extractCapcliShellArgs(...args);
export const parseMcpHttpAddrCore = (...args: Parameters<typeof parseMcpHttpAddr>): ReturnType<typeof parseMcpHttpAddr> =>
  parseMcpHttpAddr(...args);
export const rejectBannedFlagsCore = (...args: Parameters<typeof rejectBannedFlags>): ReturnType<typeof rejectBannedFlags> =>
  rejectBannedFlags(...args);
export const scanOutputFormatCore = (...args: Parameters<typeof scanOutputFormat>): ReturnType<typeof scanOutputFormat> =>
  scanOutputFormat(...args);
export const wantsVersionCore = (...args: Parameters<typeof wantsVersion>): ReturnType<typeof wantsVersion> => wantsVersion(...args);
export const validateShellArgsCore = (...args: Parameters<typeof validateShellArgs>): ReturnType<typeof validateShellArgs> =>
  validateShellArgs(...args);
export const parseMetaActionCore = (...args: Parameters<typeof parseMetaAction>): ReturnType<typeof parseMetaAction> =>
  parseMetaAction(...args);
export const rpcTlsOptionsFromWireCore = (...args: Parameters<typeof rpcTlsOptionsFromWire>): ReturnType<typeof rpcTlsOptionsFromWire> =>
  rpcTlsOptionsFromWire(...args);
export const validateUpTlsCore = (...args: Parameters<typeof validateUpTls>): ReturnType<typeof validateUpTls> => validateUpTls(...args);
export const toRpcErrorLineCore = (...args: Parameters<typeof toRpcErrorLine>): ReturnType<typeof toRpcErrorLine> =>
  toRpcErrorLine(...args);
export const collectWorktreeArchiveCore = (...args: Parameters<typeof collectWorktreeArchive>): ReturnType<typeof collectWorktreeArchive> =>
  collectWorktreeArchive(...args);
export const decodeTransportArchiveCore = (...args: Parameters<typeof decodeTransportArchive>): ReturnType<typeof decodeTransportArchive> =>
  decodeTransportArchive(...args);
export const encodeTransportArchiveCore = (...args: Parameters<typeof encodeTransportArchive>): ReturnType<typeof encodeTransportArchive> =>
  encodeTransportArchive(...args);
export const resolveBlobRefsAsyncCore = (...args: Parameters<typeof resolveBlobRefsAsync>): ReturnType<typeof resolveBlobRefsAsync> =>
  resolveBlobRefsAsync(...args);
export const resolveClientPayloadInputCore = (
  ...args: Parameters<typeof resolveClientPayloadInput>
): ReturnType<typeof resolveClientPayloadInput> => resolveClientPayloadInput(...args);
export const writeClientOutputFileCore = (...args: Parameters<typeof writeClientOutputFile>): ReturnType<typeof writeClientOutputFile> =>
  writeClientOutputFile(...args);
export const createRemoteTransportAppCore = (
  ...args: Parameters<typeof createRemoteTransportApp>
): ReturnType<typeof createRemoteTransportApp> => createRemoteTransportApp(...args);
export const invokeRpcControlVerbCore = (...args: Parameters<typeof invokeRpcControlVerb>): ReturnType<typeof invokeRpcControlVerb> =>
  invokeRpcControlVerb(...args);
export const resolveRpcEndpointCore = (...args: Parameters<typeof resolveRpcEndpoint>): ReturnType<typeof resolveRpcEndpoint> =>
  resolveRpcEndpoint(...args);
export const resolveRemoteEndpointCore = (...args: Parameters<typeof resolveRemoteEndpoint>): ReturnType<typeof resolveRemoteEndpoint> =>
  resolveRemoteEndpoint(...args);
