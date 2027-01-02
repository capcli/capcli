import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DiagCode, type IsolationProfile, createCapcliError } from "@capcli/protocol";
import {
  type OsSandboxSpec,
  type SandboxProcMode,
  type SpawnCore,
  buildOsSandboxCmd,
  linuxLibBinds,
  linuxLibLinks,
  macQuote,
  macSubpathRule,
  probeSandboxProcMode,
  sandboxUnavailableError,
} from "./sandbox.adapter.js";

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
    throw sandboxUnavailableError(
      `worker sandbox required but unavailable (prlimit not found; cannot enforce max_mem_mb=${input.maxMemMb} for server ${input.serverId} under isolated profile)`,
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

const serverSandboxCmd = (input: ServerSpawnInput, procMode: SandboxProcMode, deps: ResolvedServerSpawnDeps): readonly string[] => {
  const bin = input.cmd[0] ?? "";
  const script = input.cmd[1] !== undefined && /\.(?:js|mjs)$/i.test(input.cmd[1]) ? [input.cmd[1]] : [];
  const spec: OsSandboxSpec = {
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
  };
  return buildOsSandboxCmd(spec);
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
    throw sandboxUnavailableError(
      "worker sandbox required but unavailable (bwrap canary probe failed and no separate-uid setpriv path is available)",
    );
  }
  if (deps.platform === "darwin") {
    warnMemCapUnenforced(input, deps);
    return serverPlan(input, env, serverSandboxCmd(input, "fresh", deps), true);
  }
  throw sandboxUnavailableError(
    `worker sandbox required but unavailable (${
      deps.platform === "win32"
        ? "windows restricted token + Job Objects isolation requires a native launcher"
        : `unsupported platform ${deps.platform}`
    })`,
  );
}
