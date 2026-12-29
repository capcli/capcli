import type {
  RawHttpErrorFormatter,
  RawHttpHandler,
  RawHttpServerDeps,
  RawHttpServerHandle,
  RawHttpServerOptions,
  TlsOptions,
} from "@capcli/protocol";
import { writePrivateKeyFileAtomicWithDeps } from "./crypto.adapter.js";
import {
  type AtomicWriteOptions,
  type ConfinedWriteOptions,
  assertPrivateKeyFileMode,
  ensureDir,
  readFileBytes,
  removeTree,
  renameWithDeps,
  writeAtomicBytesWithDeps,
  writeBinaryFileWithDeps,
  writeConfinedClientFileWithDeps,
  writeConfinedFileWithDeps,
  writeTextFileWithDeps,
} from "./fs.adapter.js";
import {
  type OperatorHttpRequest,
  type OperatorHttpResponse,
  type PinnedHttpRequest,
  type PinnedHttpResponse,
  type PinnedTransportOptions,
  operatorHttpRequestWithDeps,
  pinnedHttpRequestWithDeps,
} from "./http-client.adapter.js";
import { startRawHttpServerWithDeps } from "./http-server.adapter.js";
import { afterMs, sleepSyncMs } from "./process.adapter.js";
import {
  type SandboxDeps,
  type ServerSpawnInput,
  type ServerSpawnPlan,
  type WorkerSandboxMode,
  type WorkerSpawnPlan,
  prepareServerSpawnWithDeps,
  prepareWorkerSpawnWithDeps,
  probeWorkerSandboxWithDeps,
} from "./sandbox.adapter.js";
import { probeUnixSocketWithDeps } from "./socket.adapter.js";
import {
  type SqliteFileShapeOptions,
  type SqlitePair,
  type SqliteSession,
  assertSqliteFileShapeWithDeps,
  openSqlitePairWithDeps,
  quarantineCorruptDbFilesWithDeps,
  vacuumSqliteIntoWithDeps,
  withSqliteRebuildLockWithDeps,
} from "./sqlite.adapter.js";
import { collectCappedBytes } from "./stream.adapter.js";
import {
  type MaterializeTlsOptions,
  type TlsMaterialOptions,
  loadTlsMaterialWithDeps,
  materializeTlsOptionsWithDeps,
} from "./tls.adapter.js";

const sandboxDeps: SandboxDeps = { afterMs, removeTree };

export const rename = (fromPath: string, toPath: string): void => renameWithDeps(sleepSyncMs, fromPath, toPath);

export const writeAtomicBytes = (filePath: string, bytes: Uint8Array, opts: AtomicWriteOptions): void =>
  writeAtomicBytesWithDeps(sleepSyncMs, filePath, bytes, opts);

export const writeBinaryFile = (outPath: string, bytes: Uint8Array): void => writeBinaryFileWithDeps(sleepSyncMs, outPath, bytes);

export const writeTextFile = (filePath: string, content: string): void => writeTextFileWithDeps(sleepSyncMs, filePath, content);

export const writeConfinedFile = (rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: ConfinedWriteOptions): void =>
  writeConfinedFileWithDeps(sleepSyncMs, rootDir, rawRelPath, bytes, opts);

export const writeConfinedClientFile = (rawPath: string, bytes: Uint8Array, baseDir: string, opts?: ConfinedWriteOptions): void =>
  writeConfinedClientFileWithDeps(sleepSyncMs, rawPath, bytes, baseDir, opts);

export const writePrivateKeyFileAtomic = (keyPath: string, pem: string): void =>
  writePrivateKeyFileAtomicWithDeps({ writeAtomicBytes, assertPrivateKeyFileMode }, keyPath, pem);

export const assertSqliteFileShape = (dbPath: string, opts?: SqliteFileShapeOptions): void =>
  assertSqliteFileShapeWithDeps(sleepSyncMs, dbPath, opts);

export const openSqlitePair = (dbPath: string, opts?: { readonly mustExist?: boolean | undefined }): SqlitePair =>
  openSqlitePairWithDeps({ sleepSync: sleepSyncMs, ensureDir }, dbPath, opts);

export const vacuumSqliteInto = (session: SqliteSession, destDir: string, filePath: string): void =>
  vacuumSqliteIntoWithDeps(ensureDir, session, destDir, filePath);

export const quarantineCorruptDbFiles = (dbPath: string): string => quarantineCorruptDbFilesWithDeps(sleepSyncMs, dbPath);

export const withSqliteRebuildLock = <T>(dbPath: string, fn: () => T): T => withSqliteRebuildLockWithDeps(sleepSyncMs, dbPath, fn);

export const pinnedHttpRequest = (req: PinnedHttpRequest, opts: PinnedTransportOptions = {}): Promise<PinnedHttpResponse> =>
  pinnedHttpRequestWithDeps(afterMs, req, opts);

export const operatorHttpRequest = (req: OperatorHttpRequest): Promise<OperatorHttpResponse> =>
  operatorHttpRequestWithDeps(collectCappedBytes, req);

export const startRawHttpServer = (
  options: RawHttpServerOptions,
  handler: RawHttpHandler,
  formatError: RawHttpErrorFormatter,
  deps: RawHttpServerDeps,
): RawHttpServerHandle => startRawHttpServerWithDeps(afterMs, options, handler, formatError, deps);

export const loadTlsMaterial = (value: string, opts?: TlsMaterialOptions): string => loadTlsMaterialWithDeps(readFileBytes, value, opts);

export const materializeTlsOptions = (tls: TlsOptions, opts?: MaterializeTlsOptions): TlsOptions =>
  materializeTlsOptionsWithDeps(readFileBytes, tls, opts);

export const probeUnixSocket = (socketPath: string): Promise<boolean> => probeUnixSocketWithDeps(afterMs, socketPath);

export const probeWorkerSandbox = (): Promise<boolean> => probeWorkerSandboxWithDeps(sandboxDeps);

export const prepareWorkerSpawn = (
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  sandboxMode: WorkerSandboxMode,
): Promise<WorkerSpawnPlan> => prepareWorkerSpawnWithDeps(sandboxDeps, workerFile, mode, timeoutMs, sandboxMode);

export const prepareServerSpawn = (input: ServerSpawnInput): Promise<ServerSpawnPlan> => prepareServerSpawnWithDeps(sandboxDeps, input);
