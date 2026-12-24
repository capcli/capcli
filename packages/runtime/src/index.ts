export {
  chmodPathSync,
  closeFdSync,
  copyFilePathSync,
  copyTreeSync,
  ensureDirSync,
  fileExists,
  fsConstants,
  fsExists,
  fstatFdSync,
  fsyncFdSync,
  isPathInsideDir,
  lstatPathSync,
  makeTempDirSync,
  openFdSync,
  pathExists,
  privateAwareFileMode,
  readBytesFileSync,
  readDirEntriesSync,
  readDirNamesSync,
  readFdSync,
  readFdTextSync,
  readFileBytes,
  readFileSize,
  readConfinedBytes,
  readFreeDiskPct,
  readOptionalTextFile,
  readTextFileSync,
  realpathSyncPath,
  removeTreeSync,
  renamePathSync,
  resolveCanonicalPath,
  statPathSync,
  unlinkFile,
  unlinkPathSync,
  wrapFsErr,
  writeAtomicBytes,
  writeBinaryFile,
  writeBytesFileSync,
  writeFdSync,
  writeTextFile,
} from "./fs-safe.adapter.js";
export {
  assertPrivateKeyFileMode,
  listDir,
  relativePath,
  removePath,
  renameFile,
  resolvePath,
  writeConfinedClientFile,
  writeConfinedFile,
} from "./fs-confined.adapter.js";
export type { AtomicWriteOptions, WrapFsErrOptions } from "./fs-safe.adapter.js";
export {
  pkgRootFromEntry,
  readConfinedText,
  relativizeWorkspacePath,
  resolveWorkspaceDir,
  walkWorktreeEntries,
} from "./worktree.adapter.js";
export {
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  guardSqlite,
  hasSqliteMagic,
  mapSqliteError,
  openSqliteDatabase,
  openSqlitePair,
  quarantineCorruptDbFiles,
  toSqliteSession,
  vacuumSqliteInto,
  withSqliteRebuildLock,
} from "./sqlite.adapter.js";
export type { SqliteFileShapeOptions, SqlitePair, SqlitePragmas, SqliteSession } from "./sqlite.adapter.js";
export { MANIFEST_FILE_NAME, parseAnchoredManifest, verifyAnchoredDirectory } from "./manifest-anchor.adapter.js";
export { startPolicyHttpServer } from "./http-server.wire.js";
export type {
  PolicyHttpContext,
  PolicyHttpHandler,
  PolicyHttpServerHandle,
  PolicyHttpServerOptions,
  PolicyHttpTlsLabels,
} from "./http-server.wire.js";
export {
  classifyBearerAuth,
  createCipheriv,
  createDecipheriv,
  createHash,
  decodeBase64,
  decodeBase64Text,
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
  verifyEd25519Adapter,
  verifyEd25519Sync,
} from "./crypto.adapter.js";
export { createSocketWriter, startRawHttpServer } from "./http-server.adapter.js";
export { readCappedStream } from "./stream.adapter.js";
export type { SocketWriter, SocketWriterOptions } from "./http-server.adapter.js";
export { loadTlsMaterial, materializeTlsOptions, readTlsEnvValues } from "./tls.adapter.js";
export type { MaterializeTlsOptions, TlsEnvValues, TlsMaterialOptions } from "./tls.adapter.js";
export {
  afterMs,
  newTraceId,
  nowMs,
  readEnvMap,
  readEnvVar,
  readEnvVarStrict,
  readHostUid,
  registerShutdownHook,
  sleepMs,
  stderrLog,
  writeStderrJsonLog,
} from "./runtime.adapter.js";
export type { TimerHandle } from "./runtime.adapter.js";
export { connectSocket, ipAddressFamily, listenSocket, probeUnixSocket } from "./rpc-socket.adapter.js";
export type { RuntimeConnectOptions, RuntimeListener, RuntimeSocket, RuntimeSocketHandlers } from "./rpc-socket.adapter.js";
export { spawnProcess, spawnSyncProcess, whichExecutable } from "./process.adapter.js";
export type { SpawnProcessOptions, SpawnSyncProcessOptions, SpawnSyncProcessResult, SpawnedProcess } from "./process.adapter.js";
export { zstdCompressBytes, zstdDecompressBytes } from "./compress.adapter.js";
export { stringWidth } from "./terminal.adapter.js";
export type { Dirent, Stats } from "./fs-safe.adapter.js";
export {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from "./fs-safe.adapter.js";
export { fstatSync } from "./fs-safe.adapter.js";
export { readPayloadText, readWorkspaceBlobSource, readWorktreeBlobBytes } from "./blob-source.adapter.js";
export {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
} from "./archive.wire.js";
