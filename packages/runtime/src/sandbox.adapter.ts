import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  DiagCode,
  type IsolationProfile,
  type WorkerSandboxMode,
  bunExecutableNotFoundError,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";

interface SpawnCore {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface WorkerSpawnPlan extends SpawnCore {
  readonly sandboxed: boolean;
  readonly cleanup: () => void;
}

const RM_TREE_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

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

const procArgs = (procMode: SandboxProcMode): readonly string[] =>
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

const macQuote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const macSubpathRule = (kind: string, paths: readonly string[]): string =>
  `(allow ${kind} ${paths.map((path) => `(subpath ${macQuote(path)})`).join(" ")})`;

interface OsSandboxSpec {
  readonly platform: string;
  readonly which: (name: string) => string | null;
  readonly procMode: SandboxProcMode;
  readonly networkHost: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly chdir: string;
  readonly linuxPreProcBinds: readonly string[];
  readonly linuxBindsBeforeTmpfs: readonly string[];
  readonly linuxBindsAfterDev: readonly string[];
  readonly linuxUid?: number | undefined;
  readonly linuxGid?: number | undefined;
  readonly inner: readonly string[];
  readonly macExec: string;
  readonly macReadRule: string;
  readonly macWriteRule: string;
  readonly macExtraRules: readonly string[];
  readonly macInner: readonly string[];
}

const buildOsSandboxCmd = (spec: OsSandboxSpec): readonly string[] => {
  if (spec.platform === "linux") {
    const bwrap = spec.which("bwrap");
    if (bwrap === null)
      throw createCapcliError({
        code: DiagCode.E_SANDBOX_UNAVAILABLE,
        remedy: "worker sandbox required but unavailable (bwrap not found)",
        culprit: "engine",
      });
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (spec.linuxUid !== undefined && currentUid !== undefined && currentUid !== 0 && spec.linuxUid !== currentUid)
      throw createCapcliError({
        code: DiagCode.E_SANDBOX_UNAVAILABLE,
        remedy: `worker sandbox required but unavailable (cannot map separate uid ${spec.linuxUid} as unprivileged uid ${currentUid})`,
        culprit: "engine",
      });
    return [
      bwrap,
      "--unshare-all",
      ...(spec.networkHost ? ["--share-net"] : []),
      "--die-with-parent",
      "--new-session",
      ...(spec.linuxUid !== undefined ? ["--uid", String(spec.linuxUid)] : []),
      ...(spec.linuxGid !== undefined ? ["--gid", String(spec.linuxGid)] : []),
      "--clearenv",
      ...Object.entries(spec.env).flatMap(([key, value]) => ["--setenv", key, value]),
      ...spec.linuxPreProcBinds,
      ...procArgs(spec.procMode),
      ...spec.linuxBindsBeforeTmpfs,
      "--tmpfs",
      "/tmp",
      "--dev",
      "/dev",
      ...spec.linuxBindsAfterDev,
      "--chdir",
      spec.chdir,
      ...spec.inner,
    ];
  }
  if (spec.platform === "darwin") {
    const sandboxExec = spec.which("sandbox-exec");
    if (sandboxExec === null)
      throw createCapcliError({
        code: DiagCode.E_SANDBOX_UNAVAILABLE,
        remedy: "worker sandbox required but unavailable (sandbox-exec not found)",
        culprit: "engine",
      });
    const profile = [
      "(version 1)",
      "(deny default)",
      `(allow process-exec (literal ${macQuote(spec.macExec)}))`,
      "(allow process-fork)",
      spec.macReadRule,
      spec.macWriteRule,
      ...spec.macExtraRules,
      "(allow mach-lookup)",
      spec.networkHost ? "(allow network*)" : "(deny network*)",
    ]
      .filter((part) => part.length > 0)
      .join(" ");
    return [sandboxExec, "-p", profile, ...spec.macInner];
  }
  throw createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `worker sandbox required but unavailable (unsupported platform ${spec.platform})`,
    culprit: "engine",
  });
};

const sandboxCmd = (
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  cwd: string,
  procMode: SandboxProcMode = "fresh",
): readonly string[] => {
  const bun = resolveBunExecutable();
  if (bun === null)
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: "worker sandbox required but unavailable (bun executable not found)",
      culprit: "engine",
    });
  const prlimit = process.platform === "linux" ? Bun.which("prlimit") : null;
  const upcast = mode === "upcast" ? ["--upcast"] : [];
  return buildOsSandboxCmd({
    platform: process.platform,
    which: (name: string) => Bun.which(name),
    procMode,
    networkHost: false,
    env: { BUN_BE_BUN: "1", HOME: "/tmp", TMPDIR: "/tmp" },
    chdir: "/tmp",
    linuxPreProcBinds: [...linuxLibBinds(), ...linuxLibLinks()],
    linuxBindsBeforeTmpfs: [
      "--ro-bind",
      bun,
      "/bun",
      ...(prlimit !== null ? ["--ro-bind", prlimit, "/prlimit"] : []),
      "--ro-bind",
      workerFile,
      "/cell.js",
    ],
    linuxBindsAfterDev: [],
    inner: [
      ...(prlimit !== null ? ["/prlimit", ...prlimitArgs(timeoutMs)] : []),
      "/bun",
      "--smol",
      "--no-install",
      "run",
      "/cell.js",
      ...upcast,
    ],
    macExec: bun,
    macReadRule: `(allow file-read* (literal ${macQuote(bun)}) (literal ${macQuote(workerFile)}) (subpath "/usr/lib") (subpath "/System/Library") (subpath "/Library/Apple"))`,
    macWriteRule: macSubpathRule("file-write*", [cwd]),
    macExtraRules: [],
    macInner: [bun, "--smol", "--no-install", "run", workerFile, ...upcast],
  });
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

const runSandboxProbe = async (): Promise<SandboxProcMode | null> => {
  if (await runSandboxProbeOnce("fresh")) return "fresh";
  if (process.platform === "linux" && (await runSandboxProbeOnce("bind"))) return "bind";
  return null;
};

const PROBE_CACHE = new Map<string, Promise<SandboxProcMode | null>>();

const runSandboxProbeOnce = async (procMode: SandboxProcMode): Promise<boolean> => {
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
    rmSync(root, RM_TREE_OPTS);
    rmSync(cwd, RM_TREE_OPTS);
  }
};

const probeSandboxProcMode = (): Promise<SandboxProcMode | null> => {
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
  const cleanup = (): void => rmSync(cwd, RM_TREE_OPTS);
  try {
    const procMode = sandboxMode === "required" ? await probeSandboxProcMode() : null;
    if (sandboxMode === "required" && procMode === null) {
      throw createCapcliError({
        code: DiagCode.E_SANDBOX_UNAVAILABLE,
        remedy: "worker sandbox required but unavailable (canary probe failed: sandbox could not prove filesystem and network denial)",
        culprit: "engine",
      });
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

const resolveServerSpawnDeps = (deps: ServerSpawnDeps | undefined): ResolvedServerSpawnDeps => ({
  platform: deps?.platform ?? process.platform,
  which: deps?.which ?? ((name: string) => Bun.which(name)),
  exists: deps?.exists ?? ((path: string) => existsSync(path)),
  probe: deps?.probe ?? probeSandboxProcMode,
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

const memCapBytes = (input: ServerSpawnInput): number | undefined =>
  input.maxMemMb === undefined ? undefined : input.maxMemMb * 1_048_576;

const prlimitOrThrow = (input: ServerSpawnInput, deps: ResolvedServerSpawnDeps): string => {
  const prlimit = deps.which("prlimit");
  if (prlimit === null)
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `worker sandbox required but unavailable (prlimit not found; cannot enforce max_mem_mb=${input.maxMemMb} for server ${input.serverId} under isolated profile)`,
      culprit: "engine",
    });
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

const serverSandboxCmd = (input: ServerSpawnInput, procMode: SandboxProcMode, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  const script = input.cmd[1] !== undefined && /\.(?:js|mjs)$/i.test(input.cmd[1]) ? [input.cmd[1]] : [];
  return buildOsSandboxCmd({
    platform: deps.platform,
    which: deps.which,
    procMode,
    networkHost: input.network === "host",
    env: serverEnv(input),
    chdir: input.cwd,
    linuxPreProcBinds: [],
    linuxBindsBeforeTmpfs: [],
    linuxBindsAfterDev: deps.platform === "linux" ? linuxBindArgs(input, deps) : [],
    ...(input.uid !== undefined ? { linuxUid: input.uid } : {}),
    ...(input.gid !== undefined ? { linuxGid: input.gid } : {}),
    inner: deps.platform === "linux" ? linuxInnerCmd(input, deps) : input.cmd,
    macExec: bin,
    macReadRule: macSubpathRule("file-read*", [
      bin,
      ...script,
      "/usr/lib",
      "/System/Library",
      "/Library/Apple",
      ...(input.readOnlyPaths ?? []),
    ]),
    macWriteRule: macSubpathRule("file-write*", [input.dataDir, input.cwd, ...(input.writePaths ?? [])]),
    macExtraRules: [
      ...(input.readOnlyPaths ?? []).map((path) => `(allow file-map-executable (subpath ${macQuote(path)}))`),
      ...(input.socketPaths ?? []).flatMap((path) => [
        `(allow file-read* file-write* (literal ${macQuote(path)}))`,
        `(allow network-bind network-outbound (literal ${macQuote(path)}))`,
      ]),
    ],
    macInner: input.cmd,
  });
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

export async function prepareServerSpawn(input: ServerSpawnInput): Promise<ServerSpawnPlan> {
  assertServerSpawnInput(input);
  const env = serverEnv(input);
  const deps = resolveServerSpawnDeps(input.deps);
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
      return serverPlan(input, env, serverSandboxCmd(input, procMode, deps), true);
    }
    const setprivCmd = linuxSetprivCmd(input, deps);
    if (setprivCmd !== null) return serverPlan(input, env, setprivCmd, true);
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: "worker sandbox required but unavailable (bwrap canary probe failed and no separate-uid setpriv path is available)",
      culprit: "engine",
    });
  }
  if (deps.platform === "darwin") {
    warnMemCapUnenforced(input, deps);
    return serverPlan(input, env, serverSandboxCmd(input, "fresh", deps), true);
  }
  throw createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `worker sandbox required but unavailable (${
      deps.platform === "win32"
        ? "windows restricted token + Job Objects isolation requires a native launcher"
        : `unsupported platform ${deps.platform}`
    })`,
    culprit: "engine",
  });
}
