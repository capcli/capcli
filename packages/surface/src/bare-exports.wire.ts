import { buildDivergenceConflictCore, buildTransportOkResultCore, classifyErrorInstanceCore, mapViewSigCodeCore } from "./error-map.core.js";
import { readExportedBundleDirAdapter, readLatestBundleDirAdapter } from "./fs-bundle.adapter.js";
import { readPayloadFileSafeAdapter, resolveCanonicalPathAdapter, walkWorktreeEntriesAdapter, writeBinaryFileAdapter } from "./fs.adapter.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import {
  assertInspectFlagApplicabilityCore,
  assertSyncFlagsAllowedCore,
  normalizeTurnsLimitCore,
  parseWithinDurationMsCore,
  resolveMirrorUriCore,
} from "./surface-policy.core.js";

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
