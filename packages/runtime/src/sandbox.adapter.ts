import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CapcliDomainError,
  DiagCode,
  type IsolationLevel,
  type WorkerSandboxMode,
  createCapcliError,
  extractErrCode,
  utf8Bytes,
} from "@capcli/protocol";
import { bunExecutableOrThrow, resolveBunExecutable } from "./process.adapter.js";

export function sandboxUnavailableError(remedy: string): CapcliDomainError {
  return createCapcliError({ code: DiagCode.E_SANDBOX_UNAVAILABLE, remedy, culprit: "engine" });
}

export interface StoreIsolationDeps {
  readonly platform?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exists?: ((path: string) => boolean) | undefined;
  readonly readText?: ((path: string) => string) | undefined;
  readonly statUid?: ((path: string) => number) | undefined;
  readonly getuid?: (() => number) | undefined;
}

export function detectStoreIsolation(dbPath: string, deps: StoreIsolationDeps = {}): IsolationLevel {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (env["CAPCLI_CONFINED"] === "1") return "host-confined";
  const exists = deps.exists ?? ((path: string): boolean => existsSync(path));
  const readText = deps.readText ?? ((path: string): string => readFileSync(path, "utf8"));
  const statUid = deps.statUid ?? ((path: string): number => statSync(path).uid);
  const processGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : undefined;
  const getuid = platform === "win32" ? undefined : (deps.getuid ?? processGetuid);
  try {
    const linuxContainer =
      platform === "linux" &&
      (exists("/.dockerenv") || (exists("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readText("/proc/1/cgroup"))));
    const foreignOwned = getuid !== undefined && exists(dbPath) && statUid(dbPath) !== getuid();
    if (linuxContainer || foreignOwned) return "host-confined";
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}

export interface SpawnCore {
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

export const linuxLibBinds = (): readonly string[] =>
  ["/usr/lib", "/usr/lib64", "/lib", "/lib64"].flatMap((path) =>
    existsSync(path) && !lstatSync(path).isSymbolicLink() ? ["--ro-bind", path, path] : [],
  );

export const linuxLibLinks = (): readonly string[] =>
  (
    [
      ["/lib", "usr/lib"],
      ["/lib64", "usr/lib64"],
      ["/bin", "usr/bin"],
    ] as const
  ).flatMap(([path, target]) => (existsSync(path) && lstatSync(path).isSymbolicLink() ? ["--symlink", target, path] : []));

export const macQuote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

export const macSubpathRule = (kind: string, paths: readonly string[]): string =>
  `(allow ${kind} ${paths.map((path) => `(subpath ${macQuote(path)})`).join(" ")})`;

export interface OsSandboxSpec {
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

export const buildOsSandboxCmd = (spec: OsSandboxSpec): readonly string[] => {
  if (spec.platform === "linux") {
    const bwrap = spec.which("bwrap");
    if (bwrap === null) throw sandboxUnavailableError("worker sandbox required but unavailable (bwrap not found)");
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (spec.linuxUid !== undefined && currentUid !== undefined && currentUid !== 0 && spec.linuxUid !== currentUid)
      throw sandboxUnavailableError(
        `worker sandbox required but unavailable (cannot map separate uid ${spec.linuxUid} as unprivileged uid ${currentUid})`,
      );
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
    if (sandboxExec === null) throw sandboxUnavailableError("worker sandbox required but unavailable (sandbox-exec not found)");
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
  throw sandboxUnavailableError(`worker sandbox required but unavailable (unsupported platform ${spec.platform})`);
};

const sandboxCmd = (
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  cwd: string,
  procMode: SandboxProcMode = "fresh",
): readonly string[] => {
  const bun = resolveBunExecutable();
  if (bun === null) throw sandboxUnavailableError("worker sandbox required but unavailable (bun executable not found)");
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

export const probeSandboxProcMode = (): Promise<SandboxProcMode | null> => {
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
      throw sandboxUnavailableError(
        "worker sandbox required but unavailable (canary probe failed: sandbox could not prove filesystem and network denial)",
      );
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
