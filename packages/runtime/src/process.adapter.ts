import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { bunExecutableNotFoundError, extractErrCode, ioUpstreamError } from "@capcli/protocol";
import type { TimerHandle } from "./runtime.types.js";

const IS_WIN32 = process.platform === "win32";

let cachedExecPath: string | undefined;

function resolveExecPath(): string {
  if (cachedExecPath !== undefined) return cachedExecPath;
  const bunName = IS_WIN32 ? "bun.exe" : "bun";
  const candidates = [process.execPath, join(dirname(process.execPath), bunName), Bun.which("bun"), IS_WIN32 ? Bun.which("bun.exe") : null];
  for (const candidate of candidates) {
    if (candidate !== null && candidate.length > 0 && existsSync(candidate)) {
      cachedExecPath = candidate;
      return candidate;
    }
  }
  throw bunExecutableNotFoundError(process.execPath);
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
      const resolved = resolveExecPath();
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

export interface SpawnProcessOptions {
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

export interface SpawnSyncProcessOptions {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface SpawnSyncProcessResult {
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

export function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

export interface ProcessIds {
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
  return resolveExecPath();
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

export function stderrLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
}

export function writeStderrJsonLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  stderrLog(event, { ts: nowMs(), ...fields });
}

export function afterMs(ms: number, fn: () => void): TimerHandle {
  const timer = setTimeout(fn, ms);
  return {
    cancel: (): void => {
      clearTimeout(timer);
    },
  };
}

export function everyMs(ms: number, fn: () => void): TimerHandle {
  const timer = setInterval(fn, ms);
  return {
    cancel: (): void => {
      clearInterval(timer);
    },
  };
}
