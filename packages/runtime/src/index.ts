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
  readTextFile,
  removeTree,
  rename,
  resolveCanonicalPath,
  stat,
  unlinkFile,
  walkDir,
  wrapFsErr,
  writeAtomicBytes,
  writeBinaryFile,
  writeConfinedClientFile,
  writeConfinedFile,
  writeNewFile,
  writePrivateKeyFileAtomic,
  writeTextFile,
} from "./fs.adapter.js";

export {
  dirOfPath,
  isAbsolutePath,
  isPathInsideDir,
  joinPath,
  joinPosix,
  normPosix,
  parentDir,
  relativePath,
  relativePosix,
  relativizeWorkspacePath,
  resolvePath,
  resolveWorkspaceDir,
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

export { zstdCompressBytes, zstdDecompressBytesCapped } from "./compress.adapter.js";
export {
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  hasSqliteMagic,
  mapSqliteError,
  openSqliteDatabase,
  openSqlitePair,
  quarantineCorruptDbFiles,
  readPragma,
  vacuumSqliteInto,
} from "./sqlite.adapter.js";
export type { SqliteDatabase, SqlitePair, SqliteSession } from "./sqlite.adapter.js";
export { OperatorHttpError, pinnedHttpRequest } from "./http-client.adapter.js";
export type {
  OperatorHttpRequest,
  OperatorHttpResponse,
  PinnedHttpRequest,
  PinnedHttpResponse,
  PinnedTransportOptions,
} from "./http-client.adapter.js";
export { createSocketWriter, flushDrainedWriter, startRawHttpServer } from "./http-server.adapter.js";
export type { SocketWriter } from "./http-server.adapter.js";
export { formatJsonHttpResponse, formatTypedHttpError, startPolicyHttpServer } from "./http-server.wire.js";

export { loadTlsEnv, loadTlsMaterial, materializeTlsOptions } from "./tls.wire.js";

export {
  awaitListenerReady,
  connectSocket,
  ensurePrivateSocketDir,
  ipVersion,
  listenSocket,
  namedPipePath,
  probeUnixSocket,
} from "./socket.adapter.js";
export type { RuntimeListener, RuntimeSocket } from "./socket.adapter.js";
export {
  UnixSocketRequestError,
  createIpcSocketTransport,
  ipcSocketRequest,
  serveIpcSocket,
  unixSocketRequest,
} from "./ipc-transport.wire.js";

export { detectStoreIsolation } from "./store-isolation.adapter.js";
export type { StoreIsolationDeps } from "./store-isolation.adapter.js";
export { prepareServerSpawn, prepareWorkerSpawn, probeWorkerSandbox } from "./sandbox.adapter.js";
export type { ServerSpawnDeps, ServerSpawnInput, ServerSpawnPlan, WorkerSpawnPlan } from "./sandbox.adapter.js";
export {
  afterMs,
  awaitShutdownStop,
  currentCwd,
  currentExecPath,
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
  sleepSyncMs,
  spawnProcess,
  spawnSyncProcess,
  whichExecutable,
  writeStderrJsonLog,
} from "./process.adapter.js";
export type { SpawnedProcess } from "./process.adapter.js";
export { homeDir, readEnvMap, readEnvVar, readEnvVarStrict, tempDir } from "./env.adapter.js";
export { collectCappedBytes, fdIsOpen, readCappedStream, readFdText, readStdinLines, writeFdText } from "./stream.adapter.js";
export type { CappedByteReader, CollectCappedBytesFn, TimerHandle } from "./runtime.types.js";
export { acquireExclusiveFileLock } from "./lock.adapter.js";
export type { FileLockHandle } from "./lock.adapter.js";
export { createAsyncLock, createSemaphore } from "./semaphore.wire.js";
export { stderrIsTty, stdinIsTty, stdoutIsTty, stringWidth, writeStderrText, writeStdoutText } from "./terminal.adapter.js";
export { resolveAnchoredAssetsDir, verifyAnchoredDirectory } from "./manifest-anchor.wire.js";

export { walkWorktreeEntries } from "./worktree.wire.js";
export { readPayloadText, readWorkspaceBlobSource, readWorktreeBlobBytes } from "./blob-source.wire.js";
export {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
} from "./archive.wire.js";
export { operatorHttpRequest, withSqliteRebuildLock } from "./compose.wire.js";
