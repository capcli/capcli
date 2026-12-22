import {
  readExportedBundleDirSurface,
  readLatestBundleDirSurface,
  readPayloadFileSafeSurface,
  resolveCanonicalPathSurface,
  walkWorktreeEntriesSurface,
  writeBinaryFileSurface,
} from "./bare-exports.wire.js";
import { newTraceId, nowMsCli, readEnvMap, readEnvVar, readHostUid, registerShutdownHook } from "./runtime.wire.js";
import {
  decodeBase64Surface,
  encodeBase64BytesSurface,
  fileExistsSurface,
  materializeEmbeddedSdk,
  materializeWorktreeSdkSurface,
  readFileBytesSurface,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  writeTextFile,
} from "./surface-exports.wire.js";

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
