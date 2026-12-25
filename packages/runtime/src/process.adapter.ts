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
  return Bun.spawn({
    cmd: [...options.cmd],
    stdout: "pipe",
    stderr: "pipe",
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: { ...options.env } } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
}

export function spawnSyncProcess(cmd: readonly string[], options?: SpawnSyncProcessOptions): SpawnSyncProcessResult {
  const res = Bun.spawnSync([...cmd], {
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options?.env !== undefined ? { env: { ...options.env } } : {}),
  });
  return { exitCode: res.exitCode, stdout: new Uint8Array(res.stdout), stderr: new Uint8Array(res.stderr) };
}

export function whichExecutable(name: string): string | null {
  return Bun.which(name);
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

export function currentExecPath(): string {
  return process.execPath;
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
