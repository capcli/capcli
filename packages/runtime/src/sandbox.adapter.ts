import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  type CapcliDomainError,
  DiagCode,
  type IsolationLevel,
  type IsolationProfile,
  bunExecutableNotFoundError,
  createCapcliError,
  extractErrCode,
  utf8Bytes,
} from "@capcli/protocol";
import type { AfterMsFn, RemoveTreeFn } from "./runtime.types.js";

export type WorkerSandboxMode = "required" | "cooperative";

interface SpawnCore {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface WorkerSpawnPlan extends SpawnCore {
  readonly sandboxed: boolean;
  readonly cleanup: () => void;
}

export interface SandboxDeps {
  readonly afterMs: AfterMsFn;
  readonly removeTree: RemoveTreeFn;
}

export interface StoreIsolationDeps {
  readonly platform?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exists?: ((path: string) => boolean) | undefined;
  readonly readText?: ((path: string) => string) | undefined;
  readonly statUid?: ((path: string) => number) | undefined;
  readonly getuid?: (() => number) | undefined;
}

interface ResolvedStoreIsolationDeps {
  readonly platform: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exists: (path: string) => boolean;
  readonly readText: (path: string) => string;
  readonly statUid: (path: string) => number;
  readonly getuid: (() => number) | undefined;
}

const resolveStoreIsolationDeps = (deps: StoreIsolationDeps): ResolvedStoreIsolationDeps => {
  const platform = deps.platform ?? process.platform;
  const processGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : undefined;
  return {
    platform,
    env: deps.env ?? process.env,
    exists: deps.exists ?? ((path: string): boolean => existsSync(path)),
    readText: deps.readText ?? ((path: string): string => readFileSync(path, "utf8")),
    statUid: deps.statUid ?? ((path: string): number => statSync(path).uid),
    getuid: platform === "win32" ? undefined : (deps.getuid ?? processGetuid),
  };
};

const linuxContainerConfined = (deps: ResolvedStoreIsolationDeps): boolean =>
  deps.platform === "linux" &&
  (deps.exists("/.dockerenv") ||
    (deps.exists("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(deps.readText("/proc/1/cgroup"))));

const foreignOwnedStore = (dbPath: string, deps: ResolvedStoreIsolationDeps): boolean =>
  deps.getuid !== undefined && deps.exists(dbPath) && deps.statUid(dbPath) !== deps.getuid();

export function detectStoreIsolationWithDeps(dbPath: string, deps: StoreIsolationDeps): IsolationLevel {
  const resolved = resolveStoreIsolationDeps(deps);
  if (resolved.env["CAPCLI_CONFINED"] === "1") return "host-confined";
  try {
    if (linuxContainerConfined(resolved) || foreignOwnedStore(dbPath, resolved)) return "host-confined";
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}

export function detectStoreIsolation(dbPath: string): IsolationLevel {
  return detectStoreIsolationWithDeps(dbPath, {});
}

const sandboxUnavailable = (reason: string): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `worker sandbox required but unavailable (${reason})`,
    culprit: "engine",
  });

const IS_WIN32 = process.platform === "win32";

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
  if (bun === null) throw bunExecutableNotFoundError(process.execPath);
  return bun;
};

const makeTempCwd = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "capcli-worker-"));
  if (!IS_WIN32) chmodSync(cwd, 0o700);
  return cwd;
};

const workerEnv = (cwd: string): Record<string, string> => ({
  BUN_BE_BUN: "1",
  HOME: cwd,
  TMPDIR: cwd,
  TMP: cwd,
  TEMP: cwd,
  ...(IS_WIN32
    ? {
        USERPROFILE: cwd,
        ...(process.env["SystemRoot"] !== undefined ? { SystemRoot: process.env["SystemRoot"] } : {}),
      }
    : {}),
});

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

export type SandboxProcMode = "fresh" | "bind";
type ProcMode = SandboxProcMode;

const procArgs = (procMode: ProcMode): readonly string[] =>
  existsSync("/proc") ? (procMode === "fresh" ? ["--proc", "/proc"] : ["--ro-bind", "/proc", "/proc"]) : [];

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
  const libBinds = linuxLibBinds();
  const libLinks = linuxLibLinks();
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

const runSandboxProbe = async (deps: SandboxDeps): Promise<ProcMode | null> => {
  if (await runSandboxProbeOnce(deps, "fresh")) return "fresh";
  if (process.platform === "linux" && (await runSandboxProbeOnce(deps, "bind"))) return "bind";
  return null;
};

const PROBE_CACHE = new Map<string, Promise<ProcMode | null>>();

const runSandboxProbeOnce = async (deps: SandboxDeps, procMode: ProcMode): Promise<boolean> => {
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
      env: workerEnv(cwd),
    });
    const timer = deps.afterMs(5_000, () => proc.kill(9));
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code !== 0) return false;
      const text = out.trim();
      return text.includes('"ok":true') && text.includes('"read":false') && text.includes('"net":false');
    } catch {
      return false;
    } finally {
      timer.cancel();
    }
  } catch {
    return false;
  } finally {
    deps.removeTree(root);
    deps.removeTree(cwd);
  }
};

const probeSandboxProcMode = (deps: SandboxDeps): Promise<ProcMode | null> => {
  const cached = PROBE_CACHE.get("probe");
  if (cached !== undefined) return cached;
  const started = runSandboxProbe(deps);
  PROBE_CACHE.set("probe", started);
  return started;
};

export async function probeWorkerSandboxWithDeps(deps: SandboxDeps): Promise<boolean> {
  return (await probeSandboxProcMode(deps)) !== null;
}

export async function prepareWorkerSpawnWithDeps(
  deps: SandboxDeps,
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  sandboxMode: WorkerSandboxMode,
): Promise<WorkerSpawnPlan> {
  const cwd = makeTempCwd();
  const cleanup = (): void => deps.removeTree(cwd);
  try {
    const procMode = sandboxMode === "required" ? await probeSandboxProcMode(deps) : null;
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
      env: workerEnv(cwd),
      sandboxed: sandboxMode === "required",
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export type ServerNetworkPolicy = "none" | "host";

export interface ServerSpawnDeps {
  readonly platform?: string | undefined;
  readonly which?: ((name: string) => string | null) | undefined;
  readonly exists?: ((path: string) => boolean) | undefined;
  readonly probe?: (() => Promise<SandboxProcMode | null>) | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

interface ResolvedServerSpawnDeps {
  readonly platform: string;
  readonly which: (name: string) => string | null;
  readonly exists: (path: string) => boolean;
  readonly probe: () => Promise<SandboxProcMode | null>;
  readonly warn: (line: string) => void;
}

const resolveServerSpawnDeps = (sandboxDeps: SandboxDeps, deps: ServerSpawnDeps | undefined): ResolvedServerSpawnDeps => ({
  platform: deps?.platform ?? process.platform,
  which: deps?.which ?? ((name: string) => Bun.which(name)),
  exists: deps?.exists ?? ((path: string) => existsSync(path)),
  probe: deps?.probe ?? (() => probeSandboxProcMode(sandboxDeps)),
  warn: deps?.warn ?? ((line: string) => process.stderr.write(`${line}\n`)),
});

export interface ServerSpawnInput extends SpawnCore {
  readonly profile: IsolationProfile;
  readonly serverId: string;
  readonly dataDir: string;
  readonly readOnlyPaths?: readonly string[] | undefined;
  readonly writePaths?: readonly string[] | undefined;
  readonly socketPaths?: readonly string[] | undefined;
  readonly network?: ServerNetworkPolicy | undefined;
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
  readonly maxMemMb?: number | undefined;
  readonly deps?: ServerSpawnDeps | undefined;
}

export interface ServerSpawnPlan extends SpawnCore {
  readonly profile: IsolationProfile;
  readonly sandboxed: boolean;
  readonly cleanup: () => void;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const assertServerSpawnPaths = (input: ServerSpawnInput): void => {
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
};

const assertServerSpawnLimits = (input: ServerSpawnInput): void => {
  if (
    input.maxMemMb !== undefined &&
    (!Number.isSafeInteger(input.maxMemMb) || input.maxMemMb < 1 || input.maxMemMb > Math.floor(Number.MAX_SAFE_INTEGER / 1_048_576))
  )
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `server spawn maxMemMb must be a positive integer, got ${input.maxMemMb}`,
      culprit: "caller",
    });
  for (const [label, value] of [
    ["uid", input.uid],
    ["gid", input.gid],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `server spawn ${label} must be a non-negative integer, got ${value}`,
        culprit: "caller",
      });
  }
};

const assertServerSpawnEnvKeys = (input: ServerSpawnInput): void => {
  for (const key of Object.keys(input.env)) {
    if (!ENV_KEY_RE.test(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid server env key ${JSON.stringify(key)}`,
        culprit: "caller",
      });
  }
};

const assertServerSpawnInput = (input: ServerSpawnInput): void => {
  assertServerSpawnPaths(input);
  assertServerSpawnLimits(input);
  assertServerSpawnEnvKeys(input);
};

const serverEnv = (input: ServerSpawnInput): Readonly<Record<string, string>> =>
  Object.freeze({ HOME: input.dataDir, TMPDIR: input.dataDir, ...input.env });

const assertLinuxUidMappable = (input: ServerSpawnInput): void => {
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (input.uid !== undefined && currentUid !== undefined && currentUid !== 0 && input.uid !== currentUid)
    throw sandboxUnavailable(`cannot map separate uid ${input.uid} as unprivileged uid ${currentUid}`);
};

const memCapBytes = (input: ServerSpawnInput): number | undefined =>
  input.maxMemMb === undefined ? undefined : input.maxMemMb * 1_048_576;

const prlimitOrThrow = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): string => {
  const prlimit = deps.which("prlimit");
  if (prlimit === null)
    throw sandboxUnavailable(
      `prlimit not found; cannot enforce max_mem_mb=${input.maxMemMb} for server ${input.serverId} under isolated profile`,
    );
  return prlimit;
};

const warnMemCapUnenforced = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): void => {
  if (input.maxMemMb === undefined) return;
  deps.warn(
    JSON.stringify({
      level: "warn",
      event: "server_mem_cap_unenforced",
      server_id: input.serverId,
      profile: input.profile,
      platform: deps.platform,
      max_mem_mb: input.maxMemMb,
      reason: `no RLIMIT_AS enforcement on ${deps.platform}; memory cap is advisory only`,
    }),
  );
};

const linuxInnerCmd = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const capBytes = memCapBytes(input);
  if (capBytes !== undefined) return [prlimitOrThrow(input, deps), "--fsize=1073741824", "--nofile=256", `--as=${capBytes}`, ...input.cmd];
  const prlimit = deps.which("prlimit");
  return [...(prlimit !== null ? [prlimit, "--fsize=1073741824", "--nofile=256", "--as=4294967296"] : []), ...input.cmd];
};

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

const envInterpreterOf = (input: ServerSpawnInput, parts: readonly string[], deps: ResolvedServerSpawnDeps): string | undefined => {
  const name = parts.find((part, idx) => idx > 0 && !part.startsWith("-"));
  if (name === undefined) return undefined;
  const pathEnv = input.env["PATH"] ?? process.env["PATH"] ?? "";
  return pathEnv
    .split(":")
    .map((dir) => join(dir, name))
    .find((candidate) => deps.exists(candidate));
};

const shebangInterpreterBinds = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  if (!isAbsolute(bin) || !deps.exists(bin)) return [];
  const parts = shebangParts(bin);
  const direct = parts[0];
  if (direct === undefined) return [];
  let interpreter: string | undefined;
  if (direct.endsWith("/env")) interpreter = envInterpreterOf(input, parts, deps);
  else if (isAbsolute(direct)) interpreter = direct;
  return interpreter !== undefined && deps.exists(interpreter) ? ["--ro-bind", interpreter, interpreter] : [];
};

const scriptBindArgs = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const script = input.cmd[1];
  if (script === undefined || !/\.(?:js|mjs)$/i.test(script) || !isAbsolute(script) || !deps.exists(script)) return [];
  return ["--ro-bind", script, script];
};

const linuxBindArgs = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  const prlimit = deps.which("prlimit");
  return [
    ...(prlimit !== null && deps.exists(prlimit) ? ["--ro-bind", prlimit, prlimit] : []),
    ...(deps.exists("/usr") ? ["--ro-bind", "/usr", "/usr"] : linuxLibBinds()),
    ...linuxLibLinks(),
    ...(isAbsolute(bin) && deps.exists(bin) ? ["--ro-bind", bin, bin] : []),
    ...scriptBindArgs(input, deps),
    ...shebangInterpreterBinds(input, deps),
    ...(input.readOnlyPaths ?? []).flatMap((path) => (deps.exists(path) ? ["--ro-bind", path, path] : [])),
    ...(input.writePaths ?? []).flatMap((path) => (deps.exists(path) ? ["--bind", path, path] : [])),
    ...(input.socketPaths ?? []).flatMap((path) => (deps.exists(path) ? ["--bind", path, path] : [])),
    "--bind",
    input.dataDir,
    input.dataDir,
    ...(input.cwd !== input.dataDir ? ["--bind", input.cwd, input.cwd] : []),
  ];
};

const linuxServerCmd = (input: ServerSpawnInput, procMode: ProcMode, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const bwrap = deps.which("bwrap");
  if (bwrap === null) throw sandboxUnavailable("bwrap not found");
  assertLinuxUidMappable(input);
  const env = serverEnv(input);
  const inner = linuxInnerCmd(input, deps);
  return [
    bwrap,
    "--unshare-all",
    ...(input.network === "host" ? ["--share-net"] : []),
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
    ...linuxBindArgs(input, deps),
    "--chdir",
    input.cwd,
    ...inner,
  ];
};

const linuxSetprivCmd = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] | null => {
  const setpriv = deps.which("setpriv");
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (setpriv === null || input.uid === undefined || currentUid !== 0) return null;
  const capBytes = memCapBytes(input);
  return [
    ...(capBytes !== undefined ? [prlimitOrThrow(input, deps), `--as=${capBytes}`] : []),
    setpriv,
    `--reuid=${input.uid}`,
    `--regid=${input.gid ?? input.uid}`,
    "--clear-groups",
    "--no-new-privs",
    "--inh-caps=-all",
    ...input.cmd,
  ];
};

const macServerCmd = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const sandboxExec = deps.which("sandbox-exec");
  if (sandboxExec === null) throw sandboxUnavailable("sandbox-exec not found");
  const bin = input.cmd[0] ?? "";
  const quote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const script = input.cmd[1] !== undefined && /\.(?:js|mjs)$/i.test(input.cmd[1]) ? [input.cmd[1]] : [];
  const readPaths = [bin, ...script, "/usr/lib", "/System/Library", "/Library/Apple", ...(input.readOnlyPaths ?? [])]
    .map((path) => `(subpath ${quote(path)})`)
    .join(" ");
  const writePaths = [input.dataDir, input.cwd, ...(input.writePaths ?? [])].map((path) => `(subpath ${quote(path)})`).join(" ");
  const mapExecutableRules = (input.readOnlyPaths ?? []).map((path) => `(allow file-map-executable (subpath ${quote(path)}))`).join(" ");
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
    `(allow file-write* ${writePaths})`,
    mapExecutableRules,
    socketRules,
    "(allow mach-lookup)",
    input.network === "host" ? "(allow network*)" : "(deny network*)",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return [sandboxExec, "-p", profile, ...input.cmd];
};

const serverPlan = (
  input: ServerSpawnInput,
  env: Readonly<Record<string, string>>,
  cmd: readonly string[],
  sandboxed: boolean,
): ServerSpawnPlan => ({
  cmd: Object.freeze([...cmd]),
  cwd: input.cwd,
  env,
  profile: input.profile,
  sandboxed,
  cleanup: () => undefined,
});

export async function prepareServerSpawnWithDeps(sandboxDeps: SandboxDeps, input: ServerSpawnInput): Promise<ServerSpawnPlan> {
  assertServerSpawnInput(input);
  const env = serverEnv(input);
  const deps = resolveServerSpawnDeps(sandboxDeps, input.deps);
  if (input.profile === "embedded") {
    const capBytes = memCapBytes(input);
    let cmd: readonly string[] = [...input.cmd];
    if (capBytes !== undefined && deps.platform === "linux") {
      const prlimit = deps.which("prlimit");
      if (prlimit !== null) cmd = [prlimit, `--as=${capBytes}`, ...input.cmd];
      else warnMemCapUnenforced(input, deps);
    } else if (capBytes !== undefined) {
      warnMemCapUnenforced(input, deps);
    }
    return serverPlan(input, env, cmd, false);
  }
  if (deps.platform === "linux") {
    const procMode = await deps.probe();
    if (procMode !== null) {
      return serverPlan(input, env, linuxServerCmd(input, procMode, deps), true);
    }
    const setprivCmd = linuxSetprivCmd(input, deps);
    if (setprivCmd !== null) return serverPlan(input, env, setprivCmd, true);
    throw sandboxUnavailable("bwrap canary probe failed and no separate-uid setpriv path is available");
  }
  if (deps.platform === "darwin") {
    warnMemCapUnenforced(input, deps);
    return serverPlan(input, env, macServerCmd(input, deps), true);
  }
  throw sandboxUnavailable(
    deps.platform === "win32"
      ? "windows restricted token + Job Objects isolation requires a native launcher"
      : `unsupported platform ${deps.platform}`,
  );
}
