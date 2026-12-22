import { serveDyffrCli } from "./cli-serve.wire.js";
import {
  decodeBase64TextValue,
  decodeBase64Value,
  encodeBase64BytesValue,
  encodeBase64Value,
  sha256BytesValue,
  sha256HexValue,
} from "./crypto.adapter.js";
import {
  fileExistsValue,
  pathExistsValue,
  readFileBytesValue,
  readOptionalTextFileValue,
  readPayloadFileSafe,
  readWorktreeBlobSafeValue,
  resolveCanonicalPath,
  writeAtomicBytes,
  writeBinaryFile,
  writeSecretFile,
  writeTextFileValue,
} from "./fs.adapter.js";
import { probeUnixSocket, relativizeWorkspacePath, writeConfinedClientFile } from "./rpc-client.adapter.js";
import { invokeRpcSocket } from "./rpc-client.wire.js";
import {
  createTraceId,
  extractErrorInfo,
  nowMsValue,
  readEnvMapValue,
  readEnvValue,
  readHostUidValue,
  registerShutdownHookValue,
  sleepMsValue,
} from "./runtime.adapter.js";
import {
  isPathInsideDir,
  listDirValue,
  readStdinLines,
  readStdinText,
  registerCliEntrypoint,
  relativePathValue,
  removePathValue,
  resolvePathValue,
  resolveWorkspaceDir,
  stringWidth,
  writeStderrPayload,
  writeStdoutFrame,
} from "./stdio.adapter.js";
import { readCappedStreamValue } from "./stream.adapter.js";
import { walkWorktreeEntries } from "./walk.adapter.js";

export const decodeBase64 = (...args: Parameters<typeof decodeBase64Value>): ReturnType<typeof decodeBase64Value> =>
  decodeBase64Value(...args);
export const decodeBase64Text = (...args: Parameters<typeof decodeBase64TextValue>): ReturnType<typeof decodeBase64TextValue> =>
  decodeBase64TextValue(...args);
export const encodeBase64 = (...args: Parameters<typeof encodeBase64Value>): ReturnType<typeof encodeBase64Value> =>
  encodeBase64Value(...args);
export const encodeBase64Bytes = (...args: Parameters<typeof encodeBase64BytesValue>): ReturnType<typeof encodeBase64BytesValue> =>
  encodeBase64BytesValue(...args);
export const decodeBase64Surface = (...args: Parameters<typeof decodeBase64Value>): ReturnType<typeof decodeBase64Value> =>
  decodeBase64Value(...args);
export const encodeBase64BytesSurface = (...args: Parameters<typeof encodeBase64BytesValue>): ReturnType<typeof encodeBase64BytesValue> =>
  encodeBase64BytesValue(...args);
export const sha256BytesSurface = (...args: Parameters<typeof sha256BytesValue>): ReturnType<typeof sha256BytesValue> =>
  sha256BytesValue(...args);
export const sha256BytesAdapter = (...args: Parameters<typeof sha256BytesValue>): ReturnType<typeof sha256BytesValue> =>
  sha256BytesValue(...args);
export const sha256HexAdapter = (...args: Parameters<typeof sha256HexValue>): ReturnType<typeof sha256HexValue> => sha256HexValue(...args);
export const fileExistsAdapter = (...args: Parameters<typeof fileExistsValue>): ReturnType<typeof fileExistsValue> =>
  fileExistsValue(...args);
export const fileExistsSurface = (...args: Parameters<typeof fileExistsValue>): ReturnType<typeof fileExistsValue> =>
  fileExistsValue(...args);
export const readOptionalTextFile = (...args: Parameters<typeof readOptionalTextFileValue>): ReturnType<typeof readOptionalTextFileValue> =>
  readOptionalTextFileValue(...args);
export const readOptionalTextFileAdapter = (
  ...args: Parameters<typeof readOptionalTextFileValue>
): ReturnType<typeof readOptionalTextFileValue> => readOptionalTextFileValue(...args);
export const readPayloadFileSafeAdapter = (...args: Parameters<typeof readPayloadFileSafe>): ReturnType<typeof readPayloadFileSafe> =>
  readPayloadFileSafe(...args);
export const readWorktreeBlobSafe = (...args: Parameters<typeof readWorktreeBlobSafeValue>): ReturnType<typeof readWorktreeBlobSafeValue> =>
  readWorktreeBlobSafeValue(...args);
export const readWorktreeBlobSafeAdapter = (
  ...args: Parameters<typeof readWorktreeBlobSafeValue>
): ReturnType<typeof readWorktreeBlobSafeValue> => readWorktreeBlobSafeValue(...args);
export const readFileBytesAdapter = (...args: Parameters<typeof readFileBytesValue>): ReturnType<typeof readFileBytesValue> =>
  readFileBytesValue(...args);
export const readFileBytesSurface = (...args: Parameters<typeof readFileBytesValue>): ReturnType<typeof readFileBytesValue> =>
  readFileBytesValue(...args);
export const writeBinaryFileAdapter = (...args: Parameters<typeof writeBinaryFile>): ReturnType<typeof writeBinaryFile> =>
  writeBinaryFile(...args);
export const writeTextFile = (...args: Parameters<typeof writeTextFileValue>): ReturnType<typeof writeTextFileValue> =>
  writeTextFileValue(...args);
export const writeTextFileAdapter = (...args: Parameters<typeof writeTextFileValue>): ReturnType<typeof writeTextFileValue> =>
  writeTextFileValue(...args);
export const writeAtomicBytesAdapter = (...args: Parameters<typeof writeAtomicBytes>): ReturnType<typeof writeAtomicBytes> =>
  writeAtomicBytes(...args);
export const writeSecretFileAdapter = (...args: Parameters<typeof writeSecretFile>): ReturnType<typeof writeSecretFile> =>
  writeSecretFile(...args);
export const resolveCanonicalPathAdapter = (...args: Parameters<typeof resolveCanonicalPath>): ReturnType<typeof resolveCanonicalPath> =>
  resolveCanonicalPath(...args);
export const walkWorktreeEntriesAdapter = (...args: Parameters<typeof walkWorktreeEntries>): ReturnType<typeof walkWorktreeEntries> =>
  walkWorktreeEntries(...args);
export const relativizeWorkspacePathAdapter = (
  ...args: Parameters<typeof relativizeWorkspacePath>
): ReturnType<typeof relativizeWorkspacePath> => relativizeWorkspacePath(...args);
export const newTraceId = (...args: Parameters<typeof createTraceId>): ReturnType<typeof createTraceId> => createTraceId(...args);
export const newTraceIdAdapter = (...args: Parameters<typeof createTraceId>): ReturnType<typeof createTraceId> => createTraceId(...args);
export const readEnvVar = (...args: Parameters<typeof readEnvValue>): ReturnType<typeof readEnvValue> => readEnvValue(...args);
export const readEnvVarAdapter = (...args: Parameters<typeof readEnvValue>): ReturnType<typeof readEnvValue> => readEnvValue(...args);
export const readEnvMap = (...args: Parameters<typeof readEnvMapValue>): ReturnType<typeof readEnvMapValue> => readEnvMapValue(...args);
export const readEnvMapAdapter = (...args: Parameters<typeof readEnvMapValue>): ReturnType<typeof readEnvMapValue> =>
  readEnvMapValue(...args);
export const readHostUid = (...args: Parameters<typeof readHostUidValue>): ReturnType<typeof readHostUidValue> => readHostUidValue(...args);
export const readHostUidAdapter = (...args: Parameters<typeof readHostUidValue>): ReturnType<typeof readHostUidValue> =>
  readHostUidValue(...args);
export const registerShutdownHook = (...args: Parameters<typeof registerShutdownHookValue>): ReturnType<typeof registerShutdownHookValue> =>
  registerShutdownHookValue(...args);
export const registerShutdownHookAdapter = (
  ...args: Parameters<typeof registerShutdownHookValue>
): ReturnType<typeof registerShutdownHookValue> => registerShutdownHookValue(...args);
export const extractErrorInfoAdapter = (...args: Parameters<typeof extractErrorInfo>): ReturnType<typeof extractErrorInfo> =>
  extractErrorInfo(...args);
export const nowMsCliAdapter = (...args: Parameters<typeof nowMsValue>): ReturnType<typeof nowMsValue> => nowMsValue(...args);
export const nowMsAdapter = (...args: Parameters<typeof nowMsValue>): ReturnType<typeof nowMsValue> => nowMsValue(...args);
export const sleepMsAdapter = (...args: Parameters<typeof sleepMsValue>): ReturnType<typeof sleepMsValue> => sleepMsValue(...args);
export const readCappedStream = (...args: Parameters<typeof readCappedStreamValue>): ReturnType<typeof readCappedStreamValue> =>
  readCappedStreamValue(...args);
export const readCappedStreamAdapter = (...args: Parameters<typeof readCappedStreamValue>): ReturnType<typeof readCappedStreamValue> =>
  readCappedStreamValue(...args);
export const stringWidthAdapter = (...args: Parameters<typeof stringWidth>): ReturnType<typeof stringWidth> => stringWidth(...args);
export const writeStdoutFrameAdapter = (...args: Parameters<typeof writeStdoutFrame>): ReturnType<typeof writeStdoutFrame> =>
  writeStdoutFrame(...args);
export const writeStderrPayloadAdapter = (...args: Parameters<typeof writeStderrPayload>): ReturnType<typeof writeStderrPayload> =>
  writeStderrPayload(...args);
export const registerCliEntrypointAdapter = (...args: Parameters<typeof registerCliEntrypoint>): ReturnType<typeof registerCliEntrypoint> =>
  registerCliEntrypoint(...args);
export const readStdinTextAdapter = (...args: Parameters<typeof readStdinText>): ReturnType<typeof readStdinText> => readStdinText(...args);
export const resolveWorkspaceDirAdapter = (...args: Parameters<typeof resolveWorkspaceDir>): ReturnType<typeof resolveWorkspaceDir> =>
  resolveWorkspaceDir(...args);
export const resolvePathAdapter = (...args: Parameters<typeof resolvePathValue>): ReturnType<typeof resolvePathValue> =>
  resolvePathValue(...args);
export const pathExistsAdapter = (...args: Parameters<typeof pathExistsValue>): ReturnType<typeof pathExistsValue> =>
  pathExistsValue(...args);
export const listDirAdapter = (...args: Parameters<typeof listDirValue>): ReturnType<typeof listDirValue> => listDirValue(...args);
export const removePathAdapter = (...args: Parameters<typeof removePathValue>): ReturnType<typeof removePathValue> =>
  removePathValue(...args);
export const isPathInsideDirAdapter = (...args: Parameters<typeof isPathInsideDir>): ReturnType<typeof isPathInsideDir> =>
  isPathInsideDir(...args);
export const relativePathAdapter = (...args: Parameters<typeof relativePathValue>): ReturnType<typeof relativePathValue> =>
  relativePathValue(...args);
export const readStdinLinesAdapter = (...args: Parameters<typeof readStdinLines>): ReturnType<typeof readStdinLines> =>
  readStdinLines(...args);
export const serveDyffrCliAdapter = (...args: Parameters<typeof serveDyffrCli>): ReturnType<typeof serveDyffrCli> => serveDyffrCli(...args);
export const probeUnixSocketAdapter = (...args: Parameters<typeof probeUnixSocket>): ReturnType<typeof probeUnixSocket> =>
  probeUnixSocket(...args);
export const writeConfinedClientFileAdapter = (
  ...args: Parameters<typeof writeConfinedClientFile>
): ReturnType<typeof writeConfinedClientFile> => writeConfinedClientFile(...args);
export const invokeRpcSocketAdapter = (...args: Parameters<typeof invokeRpcSocket>): ReturnType<typeof invokeRpcSocket> =>
  invokeRpcSocket(...args);
export const decodeBase64TextSurface = (...args: Parameters<typeof decodeBase64TextValue>): ReturnType<typeof decodeBase64TextValue> =>
  decodeBase64TextValue(...args);
export const encodeBase64Surface = (...args: Parameters<typeof encodeBase64Value>): ReturnType<typeof encodeBase64Value> =>
  encodeBase64Value(...args);
export const readPayloadFileSafeSurface = (...args: Parameters<typeof readPayloadFileSafe>): ReturnType<typeof readPayloadFileSafe> =>
  readPayloadFileSafe(...args);
export const writeBinaryFileSurface = (...args: Parameters<typeof writeBinaryFile>): ReturnType<typeof writeBinaryFile> =>
  writeBinaryFile(...args);
export const resolveCanonicalPathSurface = (...args: Parameters<typeof resolveCanonicalPath>): ReturnType<typeof resolveCanonicalPath> =>
  resolveCanonicalPath(...args);
export const walkWorktreeEntriesSurface = (...args: Parameters<typeof walkWorktreeEntries>): ReturnType<typeof walkWorktreeEntries> =>
  walkWorktreeEntries(...args);
export const relativizeWorkspacePathSurface = (
  ...args: Parameters<typeof relativizeWorkspacePath>
): ReturnType<typeof relativizeWorkspacePath> => relativizeWorkspacePath(...args);
export const extractErrorInfoSurface = (...args: Parameters<typeof extractErrorInfo>): ReturnType<typeof extractErrorInfo> =>
  extractErrorInfo(...args);
