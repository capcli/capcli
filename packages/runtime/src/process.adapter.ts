import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type CapcliDomainError, DiagCode, createCapcliError, extractErrCode, ioUpstreamError } from "@capcli/protocol";

const IS_WIN32 = process.platform === "win32";

let cachedExecPath: string | undefined;

export function resolveBunExecutable(): string | null {
  if (cachedExecPath !== undefined) return cachedExecPath;
  const bunName = IS_WIN32 ? "bun.exe" : "bun";
  const candidates = [process.execPath, join(dirname(process.execPath), bunName), Bun.which("bun"), IS_WIN32 ? Bun.which("bun.exe") : null];
  for (const candidate of candidates) {
    if (candidate !== null && candidate.length > 0 && existsSync(candidate)) {
      cachedExecPath = candidate;
      return candidate;
    }
  }
  return null;
}

export function bunExecutableOrThrow(): string {
  const resolved = resolveBunExecutable();
  if (resolved === null) throw bunExecutableNotFoundError(process.execPath);
  return resolved;
}

const isBunCommand = (cmd0: string): boolean => {
  const base = basename(cmd0).toLowerCase();
  return base === "bun" || base === "bun.exe" || cmd0 === process.execPath;
};

function spawnGuarded<T>(cmd: readonly string[], run: (cmd: readonly string[]) => T): T {
  try {
    return run(cmd);
  } catch (err) {
    const code = extractErrCode(err instanceof Error ? err : null);
    const cmd0 = cmd[0] ?? "";
    if (code === "ENOENT" && isBunCommand(cmd0)) {
      const resolved = bunExecutableOrThrow();
      if (resolved !== cmd0) {
        try {
          return run([resolved, ...cmd.slice(1)]);
        } catch (retryErr) {
          throw spawnError(resolved, retryErr);
        }
      }
    }
    throw spawnError(cmd0, err);
  }
}

function spawnError(cmd0: string, err: unknown): Error {
  if (err instanceof Error && err.name === "CapcliDomainError") return err;
  return ioUpstreamError(`failed to spawn ${cmd0}`, err);
}

interface SpawnProcessOptions {
  readonly cmd: readonly string[];
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly stdin?: Uint8Array | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SpawnedProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: (signal?: number) => void;
}

interface SpawnSyncProcessOptions {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

interface SpawnSyncProcessResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export function spawnProcess(options: SpawnProcessOptions): SpawnedProcess {
  return spawnGuarded(options.cmd, (cmd) =>
    Bun.spawn({
      cmd: [...cmd],
      stdout: "pipe",
      stderr: "pipe",
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: { ...options.env } } : {}),
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    }),
  );
}

export function spawnSyncProcess(cmd: readonly string[], options?: SpawnSyncProcessOptions): SpawnSyncProcessResult {
  const res = spawnGuarded(cmd, (resolvedCmd) =>
    Bun.spawnSync([...resolvedCmd], {
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.env !== undefined ? { env: { ...options.env } } : {}),
    }),
  );
  return { exitCode: res.exitCode, stdout: new Uint8Array(res.stdout), stderr: new Uint8Array(res.stderr) };
}

export function whichExecutable(name: string): string | null {
  const found = Bun.which(name);
  if (found !== null) return found;
  if (IS_WIN32 && !name.toLowerCase().endsWith(".exe")) return Bun.which(`${name}.exe`);
  return null;
}

export function nowMs(): number {
  return Date.now();
}

export function sleepSyncCore(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function retryOnWindowsBusyCore<T>(fn: () => T, sleep: (ms: number) => void, isWindows: boolean): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      const code = extractErrCode(err);
      if (!isWindows || attempt >= 10 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
      sleep(25);
    }
  }
}

export function bunExecutableNotFoundError(execPath: string): CapcliDomainError {
  return createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `bun executable not found (process.execPath=${execPath}); reinstall bun or put bun on PATH`,
    culprit: "engine",
  });
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, Math.max(0, ms));
  });
}

export function newTraceId(): string {
  return crypto.randomUUID();
}

export function readHostUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

interface ProcessIds {
  readonly uid: number;
  readonly gid: number;
}

export function processIds(): ProcessIds | undefined {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
  return { uid: process.getuid(), gid: process.getgid() };
}

export function readProcessArgv(): readonly string[] {
  return Bun.argv.slice(2);
}

export function currentPid(): number {
  return process.pid;
}

export function exitProcess(code: number): never {
  process.exit(code);
}

export function currentExecPath(): string {
  return bunExecutableOrThrow();
}

export function currentPlatform(): string {
  return process.platform;
}

export function currentCwd(): string {
  return process.cwd();
}

export function registerShutdownHook(onSignal: () => Promise<void>): () => void {
  let fired = false;
  const handler = (): void => {
    if (fired) return;
    fired = true;
    void onSignal().catch((err: Error) => {
      process.stderr.write(
        `${JSON.stringify({ event: "shutdown_error", ts: Date.now(), error: err instanceof Error ? err.message : String(err) })}\n`,
      );
    });
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
  return () => {
    process.off("SIGINT", handler);
    process.off("SIGTERM", handler);
  };
}

export async function awaitShutdownStop(handle: { readonly stop: () => Promise<void> }): Promise<void> {
  const { promise: stopped, resolve: resolveStopped } = Promise.withResolvers<void>();
  const detach = registerShutdownHook(async () => {
    try {
      await handle.stop();
    } finally {
      resolveStopped();
    }
  });
  try {
    await stopped;
  } finally {
    detach();
  }
}

export function writeStderrJsonLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ts: nowMs(), ...fields })}\n`);
}

const timerHandle = (timer: ReturnType<typeof setTimeout>, clear: (timer: ReturnType<typeof setTimeout>) => void): TimerHandle => ({
  cancel: (): void => {
    clear(timer);
  },
});

export interface TimerHandle {
  readonly cancel: () => void;
}

export function afterMs(ms: number, fn: () => void): TimerHandle {
  return timerHandle(setTimeout(fn, ms), clearTimeout);
}

export function everyMs(ms: number, fn: () => void): TimerHandle {
  return timerHandle(setInterval(fn, ms), clearInterval);
}

export function readEnvVar(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMap(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readEnvVarStrict(name: string, remedy: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${name} is set but empty; ${remedy}`, culprit: "caller" });
  return raw;
}

export function homeDir(): string {
  return homedir();
}

export function tempDir(): string {
  return tmpdir();
}

export function assertRuntimeEnvConfigCore(env: Readonly<Record<string, string | undefined>>): void {
  const envOverride = env["CAPCLI_ENV"];
  if (envOverride !== undefined && envOverride !== "dev" && envOverride !== "sim" && envOverride !== "prod")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_ENV ${JSON.stringify(envOverride)}; valid values: dev|sim|prod`,
      culprit: "caller",
    });
  const override = env["CAPCLI_WORKER_SANDBOX"];
  if (override !== undefined && override !== "required" && override !== "cooperative")
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid CAPCLI_WORKER_SANDBOX ${JSON.stringify(override)}; valid values: required|cooperative`,
      culprit: "caller",
    });
}
