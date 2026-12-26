import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  type CapcliDomainError,
  DiagCode,
  type IsolationLevel,
  type IsolationProfile,
  createCapcliError,
  extractErrCode,
  utf8Bytes,
} from "@capcli/protocol";

export type WorkerSandboxMode = "required" | "cooperative";

export interface WorkerSpawnPlan {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly sandboxed: boolean;
  readonly cleanup: () => void;
}

export function detectStoreIsolation(dbPath: string): IsolationLevel {
  if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
  try {
    if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
      return "host-confined";
    }
    if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
      return "host-confined";
    }
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}

const sandboxUnavailable = (reason: string): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `worker sandbox required but unavailable (${reason})`,
    culprit: "engine",
  });

const IS_WIN32 = process.platform === "win32";

/**
 * Spawnable Bun executable: process.execPath when it exists, else a sibling
 * bun, else PATH lookup; null when none exists. (Adapter-local copy:
 * adapters do not import adapters.)
 */
const resolveBunExecutable = (): string | null => {
  const candidates = [
    process.execPath,
    join(dirname(process.execPath), IS_WIN32 ? "bun.exe" : "bun"),
    Bun.which("bun"),
    IS_WIN32 ? Bun.which("bun.exe") : null,
  ];
  for (const candidate of candidates) {
    if (candidate !== null && candidate.length > 0 && existsSync(candidate)) return candidate;
  }
  return null;
};

const bunExecutableOrThrow = (): string => {
  const bun = resolveBunExecutable();
  if (bun === null)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `bun executable not found (process.execPath=${process.execPath}); reinstall bun or put bun on PATH`,
      culprit: "engine",
    });
  return bun;
};

const removeTreeRetry = (path: string): void => {
  // maxRetries covers transient Windows EBUSY/EPERM (open handles, AV scans).
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
};

const makeTempCwd = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "capcli-worker-"));
  // Windows has no POSIX modes (NTFS ACLs govern); chmod would only toggle
  // the read-only attribute, so no 0700 protection is claimed there.
  if (!IS_WIN32) chmodSync(cwd, 0o700);
  return cwd;
};

const prlimitArgs = (timeoutMs: number): readonly string[] => [
  `--cpu=${Math.max(1, Math.ceil(timeoutMs / 1_000) + 1)}`,
  "--fsize=16777216",
  "--nofile=64",
  "--as=1073741824",
];

const cooperativeCmd = (workerFile: string, mode: "turn" | "upcast", timeoutMs: number): readonly string[] => {
  const bunCmd = [bunExecutableOrThrow(), "--smol", "--no-install", "run", workerFile, ...(mode === "upcast" ? ["--upcast"] : [])];
  const prlimit = process.platform === "linux" ? Bun.which("prlimit") : null;
  return prlimit !== null ? [prlimit, ...prlimitArgs(timeoutMs), ...bunCmd] : bunCmd;
};

type ProcMode = "fresh" | "bind";

const procArgs = (procMode: ProcMode): readonly string[] =>
  existsSync("/proc") ? (procMode === "fresh" ? ["--proc", "/proc"] : ["--ro-bind", "/proc", "/proc"]) : [];

const linuxSandboxCmd = (
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  procMode: ProcMode = "fresh",
): readonly string[] => {
  const bwrap = Bun.which("bwrap");
  if (bwrap === null) throw sandboxUnavailable("bwrap not found");
  const bun = resolveBunExecutable();
  if (bun === null) throw sandboxUnavailable("bun executable not found");
  const prlimit = Bun.which("prlimit");
  const inner = [
    ...(prlimit !== null ? ["/prlimit", ...prlimitArgs(timeoutMs)] : []),
    "/bun",
    "--smol",
    "--no-install",
    "run",
    "/cell.js",
    ...(mode === "upcast" ? ["--upcast"] : []),
  ];
  const libBinds = ["/usr/lib", "/usr/lib64", "/lib", "/lib64"].flatMap((path) =>
    existsSync(path) && !lstatSync(path).isSymbolicLink() ? ["--ro-bind", path, path] : [],
  );
  const libLinks = [
    ["/lib", "usr/lib"],
    ["/lib64", "usr/lib64"],
    ["/bin", "usr/bin"],
  ].flatMap(([path, target]) =>
    path !== undefined && target !== undefined && existsSync(path) && lstatSync(path).isSymbolicLink() ? ["--symlink", target, path] : [],
  );
  return [
    bwrap,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--setenv",
    "BUN_BE_BUN",
    "1",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    ...libBinds,
    ...libLinks,
    ...procArgs(procMode),
    "--ro-bind",
    bun,
    "/bun",
    ...(prlimit !== null ? ["--ro-bind", prlimit, "/prlimit"] : []),
    "--ro-bind",
    workerFile,
    "/cell.js",
    "--tmpfs",
    "/tmp",
    "--dev",
    "/dev",
    "--chdir",
    "/tmp",
    ...inner,
  ];
};

const macSandboxCmd = (workerFile: string, mode: "turn" | "upcast", cwd: string): readonly string[] => {
  const sandboxExec = Bun.which("sandbox-exec");
  if (sandboxExec === null) throw sandboxUnavailable("sandbox-exec not found");
  const bun = resolveBunExecutable();
  if (bun === null) throw sandboxUnavailable("bun executable not found");
  const quote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const profile = [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${quote(bun)}))`,
    "(allow process-fork)",
    `(allow file-read* (literal ${quote(bun)}) (literal ${quote(workerFile)}) (subpath "/usr/lib") (subpath "/System/Library") (subpath "/Library/Apple"))`,
    `(allow file-write* (subpath ${quote(cwd)}))`,
    "(allow mach-lookup)",
    "(deny network*)",
  ].join(" ");
  return [sandboxExec, "-p", profile, bun, "--smol", "--no-install", "run", workerFile, ...(mode === "upcast" ? ["--upcast"] : [])];
};

const sandboxCmd = (
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  cwd: string,
  procMode: ProcMode = "fresh",
): readonly string[] => {
  if (process.platform === "linux") return linuxSandboxCmd(workerFile, mode, timeoutMs, procMode);
  if (process.platform === "darwin") return macSandboxCmd(workerFile, mode, cwd);
  throw sandboxUnavailable(`unsupported platform ${process.platform}`);
};

// Self-contained canary: proves the sandbox denies both sentinel-file reads
// and outbound TCP. No imports, so it runs under --no-install in the sandbox.
const probeScript = (sentinelPath: string): string =>
  [
    "let read = false;",
    `try { read = (await Bun.file(${JSON.stringify(sentinelPath)}).text()).length > 0; } catch { read = false; }`,
    "const net = await new Promise((resolve) => {",
    "  const done = (value) => resolve(value);",
    '  Bun.connect({ hostname: "127.0.0.1", port: 9, socket: { data() {}, open(sock) { sock.terminate(); done(true); }, error() { done(false); } } }).catch(() => done(false));',
    "  setTimeout(() => done(false), 750);",
    "});",
    "console.log(JSON.stringify({ ok: true, read, net }));",
  ].join("\n");

const runSandboxProbe = async (): Promise<ProcMode | null> => {
  if (await runSandboxProbeOnce("fresh")) return "fresh";
  if (process.platform === "linux" && (await runSandboxProbeOnce("bind"))) return "bind";
  return null;
};

const PROBE_CACHE = new Map<string, Promise<ProcMode | null>>();

const runSandboxProbeOnce = async (procMode: ProcMode): Promise<boolean> => {
  const root = makeTempCwd();
  const cwd = makeTempCwd();
  try {
    const sentinel = join(root, "sentinel.txt");
    const probeFile = join(root, "probe.js");
    writeFileSync(sentinel, crypto.randomUUID(), { mode: 0o600 });
    writeFileSync(probeFile, probeScript(sentinel), { mode: 0o600 });
    const proc = Bun.spawn({
      cmd: [...sandboxCmd(probeFile, "turn", 5_000, cwd, procMode)],
      stdin: utf8Bytes("{}"),
      stdout: "pipe",
      stderr: "pipe",
      cwd,
      env: { BUN_BE_BUN: "1", HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
    });
    const timer = setTimeout(() => proc.kill(9), 5_000);
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code !== 0) return false;
      const text = out.trim();
      return text.includes('"ok":true') && text.includes('"read":false') && text.includes('"net":false');
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  } finally {
    removeTreeRetry(root);
    removeTreeRetry(cwd);
  }
};

const probeSandboxProcMode = (): Promise<ProcMode | null> => {
  const cached = PROBE_CACHE.get("probe");
  if (cached !== undefined) return cached;
  const started = runSandboxProbe();
  PROBE_CACHE.set("probe", started);
  return started;
};

export async function probeWorkerSandbox(): Promise<boolean> {
  return (await probeSandboxProcMode()) !== null;
}

export async function prepareWorkerSpawn(
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  sandboxMode: WorkerSandboxMode,
): Promise<WorkerSpawnPlan> {
  const cwd = makeTempCwd();
  const cleanup = (): void => removeTreeRetry(cwd);
  try {
    const procMode = sandboxMode === "required" ? await probeSandboxProcMode() : null;
    if (sandboxMode === "required" && procMode === null) {
      throw sandboxUnavailable("canary probe failed: sandbox could not prove filesystem and network denial");
    }
    const cmd =
      sandboxMode === "required" && procMode !== null
        ? sandboxCmd(workerFile, mode, timeoutMs, cwd, procMode)
        : cooperativeCmd(workerFile, mode, timeoutMs);
    return {
      cmd,
      cwd,
      env: { BUN_BE_BUN: "1", HOME: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
      sandboxed: sandboxMode === "required",
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export interface ServerSpawnInput {
  readonly profile: IsolationProfile;
  readonly serverId: string;
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Writable per-server data dir (the only writable tree besides cwd when distinct). */
  readonly dataDir: string;
  readonly readOnlyPaths?: readonly string[] | undefined;
  /** Unix socket paths the server may bind/connect (darwin sandbox-exec profile). */
  readonly socketPaths?: readonly string[] | undefined;
  /** Separate UID for isolated profile; unprivileged callers may only map their own uid. */
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
}

export interface ServerSpawnPlan {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly profile: IsolationProfile;
  readonly sandboxed: boolean;
  readonly cleanup: () => void;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const assertServerSpawnInput = (input: ServerSpawnInput): void => {
  if (input.cmd.length === 0 || (input.cmd[0] ?? "").length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "server spawn cmd must be non-empty", culprit: "caller" });
  for (const [label, path] of [
    ["cwd", input.cwd],
    ["dataDir", input.dataDir],
  ] as const) {
    if (!isAbsolute(path))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server spawn ${label} must be absolute: ${path}`,
        culprit: "caller",
      });
  }
  for (const key of Object.keys(input.env)) {
    if (!ENV_KEY_RE.test(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid server env key ${JSON.stringify(key)}`,
        culprit: "caller",
      });
  }
};

const serverEnv = (input: ServerSpawnInput): Readonly<Record<string, string>> =>
  Object.freeze({ HOME: input.dataDir, TMPDIR: input.dataDir, ...input.env });

const linuxLibBinds = (): readonly string[] =>
  ["/usr/lib", "/usr/lib64", "/lib", "/lib64"].flatMap((path) =>
    existsSync(path) && !lstatSync(path).isSymbolicLink() ? ["--ro-bind", path, path] : [],
  );

const linuxLibLinks = (): readonly string[] =>
  (
    [
      ["/lib", "usr/lib"],
      ["/lib64", "usr/lib64"],
      ["/bin", "usr/bin"],
    ] as const
  ).flatMap(([path, target]) => (existsSync(path) && lstatSync(path).isSymbolicLink() ? ["--symlink", target, path] : []));

const assertLinuxUidMappable = (input: ServerSpawnInput): void => {
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (input.uid !== undefined && currentUid !== undefined && currentUid !== 0 && input.uid !== currentUid)
    throw sandboxUnavailable(`cannot map separate uid ${input.uid} as unprivileged uid ${currentUid}`);
};

const linuxInnerCmd = (input: ServerSpawnInput): readonly string[] => {
  const prlimit = Bun.which("prlimit");
  return [...(prlimit !== null ? [prlimit, "--fsize=1073741824", "--nofile=256", "--as=4294967296"] : []), ...input.cmd];
};

/**
 * Script bins (`#!/usr/bin/env bun`) need their interpreter inside the
 * sandbox: resolve the shebang (env -> PATH lookup) and ro-bind it.
 * The bin itself is operator-configured and sha-pinned by the supervisor.
 */
const shebangParts = (bin: string): readonly string[] => {
  let head = "";
  try {
    head = readFileSync(bin, "utf8").slice(0, 256);
  } catch {
    return [];
  }
  const line = head.startsWith("#!") ? (head.split("\n")[0] ?? "") : "";
  return line
    .slice(2)
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
};

const envInterpreterOf = (input: ServerSpawnInput, parts: readonly string[]): string | undefined => {
  const name = parts.find((part, idx) => idx > 0 && !part.startsWith("-"));
  if (name === undefined) return undefined;
  const pathEnv = input.env["PATH"] ?? process.env["PATH"] ?? "";
  return pathEnv
    .split(":")
    .map((dir) => join(dir, name))
    .find((candidate) => existsSync(candidate));
};

const shebangInterpreterBinds = (input: ServerSpawnInput): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  if (!isAbsolute(bin) || !existsSync(bin)) return [];
  const parts = shebangParts(bin);
  const direct = parts[0];
  if (direct === undefined) return [];
  let interpreter: string | undefined;
  if (direct.endsWith("/env")) interpreter = envInterpreterOf(input, parts);
  else if (isAbsolute(direct)) interpreter = direct;
  return interpreter !== undefined && existsSync(interpreter) ? ["--ro-bind", interpreter, interpreter] : [];
};

const linuxBindArgs = (input: ServerSpawnInput): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  return [
    ...(existsSync("/usr") ? ["--ro-bind", "/usr", "/usr"] : linuxLibBinds()),
    ...linuxLibLinks(),
    ...(isAbsolute(bin) && existsSync(bin) ? ["--ro-bind", bin, bin] : []),
    ...shebangInterpreterBinds(input),
    ...(input.readOnlyPaths ?? []).flatMap((path) => (existsSync(path) ? ["--ro-bind", path, path] : [])),
    // Kernel/chan IPC sockets: bind the socket files themselves (chan
    // usually rides the dataDir bind; the kernel bus socket does not).
    ...(input.socketPaths ?? []).flatMap((path) => (existsSync(path) ? ["--bind", path, path] : [])),
    "--bind",
    input.dataDir,
    input.dataDir,
    ...(input.cwd !== input.dataDir ? ["--bind", input.cwd, input.cwd] : []),
  ];
};

const linuxServerCmd = (input: ServerSpawnInput, procMode: ProcMode): readonly string[] => {
  const bwrap = Bun.which("bwrap");
  if (bwrap === null) throw sandboxUnavailable("bwrap not found");
  assertLinuxUidMappable(input);
  const env = serverEnv(input);
  const inner = linuxInnerCmd(input);
  return [
    bwrap,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    ...(input.uid !== undefined ? ["--uid", String(input.uid)] : []),
    ...(input.gid !== undefined ? ["--gid", String(input.gid)] : []),
    "--clearenv",
    ...Object.entries(env).flatMap(([key, value]) => ["--setenv", key, value]),
    ...procArgs(procMode),
    "--tmpfs",
    "/tmp",
    "--dev",
    "/dev",
    ...linuxBindArgs(input),
    "--chdir",
    input.cwd,
    ...inner,
  ];
};

const linuxSetprivCmd = (input: ServerSpawnInput): readonly string[] | null => {
  const setpriv = Bun.which("setpriv");
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (setpriv === null || input.uid === undefined || currentUid !== 0) return null;
  return [
    setpriv,
    `--reuid=${input.uid}`,
    `--regid=${input.gid ?? input.uid}`,
    "--clear-groups",
    "--no-new-privs",
    "--inh-caps=-all",
    ...input.cmd,
  ];
};

const macServerCmd = (input: ServerSpawnInput): readonly string[] => {
  const sandboxExec = Bun.which("sandbox-exec");
  if (sandboxExec === null) throw sandboxUnavailable("sandbox-exec not found");
  const bin = input.cmd[0] ?? "";
  const quote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const readPaths = [bin, "/usr/lib", "/System/Library", "/Library/Apple", ...(input.readOnlyPaths ?? [])]
    .map((path) => `(subpath ${quote(path)})`)
    .join(" ");
  const socketRules = (input.socketPaths ?? [])
    .flatMap((path) => [
      `(allow file-read* file-write* (literal ${quote(path)}))`,
      `(allow network-bind network-outbound (literal ${quote(path)}))`,
    ])
    .join(" ");
  const profile = [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${quote(bin)}))`,
    "(allow process-fork)",
    `(allow file-read* ${readPaths})`,
    `(allow file-write* (subpath ${quote(input.dataDir)}) (subpath ${quote(input.cwd)}))`,
    socketRules,
    "(allow mach-lookup)",
    "(deny network*)",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return [sandboxExec, "-p", profile, ...input.cmd];
};

/**
 * Prepare a server spawn under the declared isolation profile.
 * `embedded` is hygiene only and returns the command unchanged.
 * `isolated` requires real OS separation (bwrap canary probe on Linux,
 * sandbox-exec on macOS, separate UID via setpriv as root) and fails with
 * typed E_SANDBOX_UNAVAILABLE when unavailable — it never silently
 * downgrades to embedded. Windows restricted-token/Job-Object isolation
 * has no command-prefix form, so it fails typed until a native launcher
 * exists; that is the sanctioned behavior, not a fallback.
 */
export async function prepareServerSpawn(input: ServerSpawnInput): Promise<ServerSpawnPlan> {
  assertServerSpawnInput(input);
  const env = serverEnv(input);
  if (input.profile === "embedded") {
    return { cmd: Object.freeze([...input.cmd]), cwd: input.cwd, env, profile: input.profile, sandboxed: false, cleanup: () => undefined };
  }
  if (process.platform === "linux") {
    const procMode = await probeSandboxProcMode();
    if (procMode !== null) {
      return {
        cmd: Object.freeze(linuxServerCmd(input, procMode)),
        cwd: input.cwd,
        env,
        profile: input.profile,
        sandboxed: true,
        cleanup: () => undefined,
      };
    }
    const setprivCmd = linuxSetprivCmd(input);
    if (setprivCmd !== null) {
      return { cmd: Object.freeze(setprivCmd), cwd: input.cwd, env, profile: input.profile, sandboxed: true, cleanup: () => undefined };
    }
    throw sandboxUnavailable("bwrap canary probe failed and no separate-uid setpriv path is available");
  }
  if (process.platform === "darwin") {
    return {
      cmd: Object.freeze(macServerCmd(input)),
      cwd: input.cwd,
      env,
      profile: input.profile,
      sandboxed: true,
      cleanup: () => undefined,
    };
  }
  throw sandboxUnavailable(
    process.platform === "win32"
      ? "windows restricted token + Job Objects isolation requires a native launcher"
      : `unsupported platform ${process.platform}`,
  );
}
