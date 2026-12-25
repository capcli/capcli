import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CapcliDomainError, DiagCode, type IsolationLevel, createCapcliError, extractErrCode, utf8Bytes } from "@capcli/protocol";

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

const makeTempCwd = (): string => {
  const cwd = mkdtempSync(join(tmpdir(), "capcli-worker-"));
  chmodSync(cwd, 0o700);
  return cwd;
};

const prlimitArgs = (timeoutMs: number): readonly string[] => [
  `--cpu=${Math.max(1, Math.ceil(timeoutMs / 1_000) + 1)}`,
  "--fsize=16777216",
  "--nofile=64",
  "--as=1073741824",
];

const cooperativeCmd = (workerFile: string, mode: "turn" | "upcast", timeoutMs: number): readonly string[] => {
  const bunCmd = [process.execPath, "--smol", "--no-install", "run", workerFile, ...(mode === "upcast" ? ["--upcast"] : [])];
  const prlimit = process.platform === "linux" ? Bun.which("prlimit") : null;
  return prlimit !== null ? [prlimit, ...prlimitArgs(timeoutMs), ...bunCmd] : bunCmd;
};

const linuxSandboxCmd = (workerFile: string, mode: "turn" | "upcast", timeoutMs: number): readonly string[] => {
  const bwrap = Bun.which("bwrap");
  if (bwrap === null) throw sandboxUnavailable("bwrap not found");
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
    "--ro-bind",
    process.execPath,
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
  const quote = (path: string): string => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const profile = [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${quote(process.execPath)}))`,
    "(allow process-fork)",
    `(allow file-read* (literal ${quote(process.execPath)}) (literal ${quote(workerFile)}) (subpath "/usr/lib") (subpath "/System/Library") (subpath "/Library/Apple"))`,
    `(allow file-write* (subpath ${quote(cwd)}))`,
    "(allow mach-lookup)",
    "(deny network*)",
  ].join(" ");
  return [
    sandboxExec,
    "-p",
    profile,
    process.execPath,
    "--smol",
    "--no-install",
    "run",
    workerFile,
    ...(mode === "upcast" ? ["--upcast"] : []),
  ];
};

const sandboxCmd = (workerFile: string, mode: "turn" | "upcast", timeoutMs: number, cwd: string): readonly string[] => {
  if (process.platform === "linux") return linuxSandboxCmd(workerFile, mode, timeoutMs);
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

const PROBE_CACHE = new Map<string, Promise<boolean>>();

const runSandboxProbe = async (): Promise<boolean> => {
  const root = makeTempCwd();
  const cwd = makeTempCwd();
  try {
    const sentinel = join(root, "sentinel.txt");
    const probeFile = join(root, "probe.js");
    writeFileSync(sentinel, crypto.randomUUID(), { mode: 0o600 });
    writeFileSync(probeFile, probeScript(sentinel), { mode: 0o600 });
    const proc = Bun.spawn({
      cmd: [...sandboxCmd(probeFile, "turn", 5_000, cwd)],
      stdin: utf8Bytes("{}"),
      stdout: "pipe",
      stderr: "pipe",
      cwd,
      env: { BUN_BE_BUN: "1", HOME: cwd, TMPDIR: cwd },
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
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
};

export function probeWorkerSandbox(): Promise<boolean> {
  const cached = PROBE_CACHE.get("probe");
  if (cached !== undefined) return cached;
  const started = runSandboxProbe();
  PROBE_CACHE.set("probe", started);
  return started;
}

export async function prepareWorkerSpawn(
  workerFile: string,
  mode: "turn" | "upcast",
  timeoutMs: number,
  sandboxMode: WorkerSandboxMode,
): Promise<WorkerSpawnPlan> {
  const cwd = makeTempCwd();
  const cleanup = (): void => rmSync(cwd, { recursive: true, force: true });
  try {
    if (sandboxMode === "required" && !(await probeWorkerSandbox())) {
      throw sandboxUnavailable("canary probe failed: sandbox could not prove filesystem and network denial");
    }
    const cmd = sandboxMode === "required" ? sandboxCmd(workerFile, mode, timeoutMs, cwd) : cooperativeCmd(workerFile, mode, timeoutMs);
    return {
      cmd,
      cwd,
      env: { BUN_BE_BUN: "1", HOME: cwd, TMPDIR: cwd },
      sandboxed: sandboxMode === "required",
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
