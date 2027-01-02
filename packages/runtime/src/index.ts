export {
  appendTextFile,
  assertPrivateKeyFileMode,
  chmodPath,
  copyFile,
  cpTree,
  ensureDir,
  fileExists,
  listDir,
  lstat,
  makeSocketSafeTempDir,
  makeTempDir,
  overwriteFileBytes,
  pathExists,
  privateAwareFileMode,
  readConfinedBytes,
  readDirEntries,
  readDirNames,
  readFileBytes,
  readFileRange,
  readFileSize,
  readFreeDiskPct,
  readOptionalTextFile,
  readPrivateKeyFile,
  readTextFile,
  removeTree,
  renameWithRetry,
  resolveCanonicalPath,
  stat,
  unlinkFile,
  walkDir,
  wrapFsErr,
  writeAtomicBytes,
  writeBinaryFile,
  writeConfinedFile,
  writeNewFile,
  writePrivateKeyFileAtomic,
  writeTextFile,
} from "./fs.adapter.js";
export type { FileStat } from "./fs.adapter.js";

export {
  isAbsolutePath,
  isPathInsideDir,
  joinPath,
  parentDir,
  relativePath,
  relativizePath,
  resolveAncestorDir,
  resolvePath,
} from "./path.adapter.js";
export { fileUrlToPath, isBunfsPath, pkgRootFromEntry, resolveEntryPath, resolvePkgRoot } from "./module-loader.adapter.js";
export {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  classifyBearerAuth,
  decodeBase64,
  decodeHex,
  deriveEd25519PublicKeySync,
  encodeBase64,
  generateEd25519KeyPairSync,
  hmacSha256Bytes,
  hmacSha256Hex,
  normalizeEd25519PublicKeySync,
  randomBytes,
  sha256Bytes,
  sha256Hex,
  signEd25519Sync,
  timingSafeEqBytes,
  timingSafeTokenEq,
  verifyEd25519Sync,
} from "./crypto.adapter.js";

export { assertSingleZstdFrame, inspectZstdFrame, zstdCompressBytes, zstdDecompressBytesCapped } from "./crypto.adapter.js";
export type { ZstdFrameInfo, ZstdFrameInspection } from "./crypto.adapter.js";
export {
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  hasSqliteMagic,
  mapSqliteError,
  openSqliteDatabase,
  openSqlitePair,
  quarantineCorruptDbFiles,
  readPragma,
  reqSqlBlob,
  reqSqlNum,
  reqSqlStr,
  vacuumSqliteInto,
} from "./sqlite.adapter.js";
export type { SqlScalar, SqliteDatabase, SqlitePair, SqliteSession } from "./sqlite.adapter.js";
export { OperatorHttpError, operatorHttpRequest, pinnedHttpRequest } from "./http-client.adapter.js";
export type {
  OperatorHttpRequest,
  OperatorHttpResponse,
  PinnedHttpRequest,
  PinnedHttpResponse,
  PinnedTransportOptions,
} from "./http-client.adapter.js";
export { formatJsonHttpResponse, formatTypedHttpError, startPolicyHttpServer } from "./http-server.wire.js";

export { loadTlsEnv, loadTlsMaterial, materializeTlsOptions } from "./tls.wire.js";

export {
  awaitListenerReady,
  claimStaleSocketPath,
  connectSocket,
  createSocketWriter,
  ensurePrivateSocketDir,
  flushDrainedWriter,
  ipVersion,
  listenSocket,
  namedPipePath,
  probeUnixSocket,
} from "./socket.adapter.js";
export type { RuntimeListener, RuntimeSocket, SocketWriter } from "./socket.adapter.js";
export {
  UnixSocketRequestError,
  createIpcSocketTransport,
  ipcSocketRequest,
  serveIpcSocket,
  unixSocketRequest,
} from "./ipc-transport.wire.js";
export type { IpcServeHandle, IpcServeHandler, IpcServeOptions } from "./ipc-transport.wire.js";
export { invokeRpcControl, invokeRpcHttp, invokeRpcLine, invokeRpcUnix } from "./rpc-transport.wire.js";
export type { RpcControlOptions, RpcControlResult, RpcTransportOptions } from "./rpc-transport.wire.js";

export { detectStoreIsolation, prepareWorkerSpawn, probeWorkerSandbox } from "./sandbox.adapter.js";
export type { StoreIsolationDeps, WorkerSpawnPlan } from "./sandbox.adapter.js";
export { prepareServerSpawn } from "./server-sandbox.adapter.js";
export type { ServerSpawnDeps, ServerSpawnInput, ServerSpawnPlan } from "./server-sandbox.adapter.js";
export {
  afterMs,
  awaitShutdownStop,
  bunExecutableOrThrow,
  currentCwd,
  currentPid,
  currentPlatform,
  everyMs,
  exitProcess,
  newTraceId,
  nowMs,
  processIds,
  readHostUid,
  readProcessArgv,
  registerShutdownHook,
  sleepMs,
  spawnProcess,
  spawnSyncProcess,
  whichExecutable,
  writeStderrJsonLog,
} from "./process.adapter.js";
export type { SpawnedProcess } from "./process.adapter.js";
export { assertRuntimeEnvConfig, homeDir, readEnvMap, readEnvVar, readEnvVarStrict, tempDir } from "./process.adapter.js";
export { collectCappedBytes, fdIsOpen, readCappedStream, readFdText, readStdinLines, writeFdText } from "./stream.adapter.js";
export type { TimerHandle } from "./process.adapter.js";
export { acquireExclusiveFileLock } from "./lock.adapter.js";
export type { FileLockHandle } from "./lock.adapter.js";
export { createAsyncLock, createSemaphore } from "./semaphore.wire.js";
export { stderrIsTty, stdinIsTty, stdoutIsTty, stringWidth, writeStderrText, writeStdoutText } from "./stream.adapter.js";
export { resolveAnchoredAssetsDir, verifyAnchoredDirectory } from "./manifest-anchor.wire.js";

export {
  collectArchiveEntries,
  readBlobSource,
  readConfinedBlobBytes,
  readPayloadText,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  walkArchiveEntries,
} from "./archive.wire.js";
export type { ArchiveCollectOptions, ArchiveWalkOptions, ConfinedBlobOptions } from "./archive.wire.js";
