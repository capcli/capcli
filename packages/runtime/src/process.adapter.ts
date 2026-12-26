import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DiagCode, createCapcliError, extractErrCode } from "@capcli/protocol";

const IS_WIN32 = process.platform === "win32";

let cachedExecPath: string | undefined;

/**
 * Resolve a spawnable Bun executable. process.execPath can point at a path
 * that does not exist (stale install layout, shimmed launch), which makes
 * every self-spawn fail with a raw ENOENT; fall back to a sibling bun next
 * to execPath, then to PATH lookup. Throws a typed domain error when no
 * candidate exists.
 */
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
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `bun executable not found (process.execPath=${process.execPath}); reinstall bun or put bun on PATH`,
    culprit: "engine",
  });
}

const isBunCommand = (cmd0: string): boolean => {
  const base = basename(cmd0).toLowerCase();
  return base === "bun" || base === "bun.exe" || cmd0 === process.execPath;
};

/**
 * Run a spawn, retrying once with the resolved Bun executable when the
 * requested self-spawn target is missing, and surfacing any remaining
 * spawn failure as a typed domain error instead of a raw ENOENT stack.
 */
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
  const code = extractErrCode(err instanceof Error ? err : null);
  return createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `failed to spawn ${cmd0}${code !== undefined ? ` (${code})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
    culprit: "engine",
  });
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
  // Windows PATH lookup is extension-driven; try the .exe form explicitly.
  if (IS_WIN32 && !name.toLowerCase().endsWith(".exe")) return Bun.which(`${name}.exe`);
  return null;
}

export function nowMs(): number {
  return Date.now();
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

export function currentPid(): number {
  return process.pid;
}

/** Terminate the process with `code`; the sole raw `process.exit` touchpoint. */
export function exitProcess(code: number): never {
  process.exit(code);
}

/** Spawnable Bun executable path (see resolveExecPath fallbacks). */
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

export function stderrLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
}

export function writeStderrJsonLog(event: string, fields: Readonly<Record<string, string | number | boolean>>): void {
  stderrLog(event, { ts: nowMs(), ...fields });
}

export interface TimerHandle {
  readonly cancel: () => void;
}

export function afterMs(ms: number, fn: () => void): TimerHandle {
  const timer = setTimeout(fn, ms);
  return {
    cancel: (): void => {
      clearTimeout(timer);
    },
  };
}
