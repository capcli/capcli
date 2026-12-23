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

export function zstdCompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function stringWidth(text: string): number {
  return Bun.stringWidth(text);
}
