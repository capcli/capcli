import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, cpSync, existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { makeSocketSafeTempDir } from "@capcli/runtime";

export interface RunResult {
  readonly rc: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOpts {
  readonly permit?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly cwd?: string;
  readonly state_dir?: string;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const resolveCapcliBin = (scriptDir: string, label: string): string => {
  const repoRoot = resolve(scriptDir, "..", "..");
  const bin = process.env["CAPCLI_BIN"] ?? join(repoRoot, "dist", process.platform === "win32" ? "capcli.exe" : "capcli");
  if (!existsSync(bin)) {
    process.stderr.write(`${label} e2e: capcli binary not found at ${bin}; build+compile first (or set CAPCLI_BIN)\n`);
    process.exit(1);
  }
  return bin;
};

export const makeE2eWork = (prefix: string): string => makeSocketSafeTempDir(prefix, "cap-");

export const removeTree = async (dir: string): Promise<void> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 200));
    }
    if (!existsSync(dir)) return;
  }
  throw new Error(`cleanup survivor ${dir} still exists after rmSync retries`);
};

export interface GrantOpts {
  readonly principal: string;
  readonly scope_key: string;
  readonly turn_budget?: number;
  readonly rights: string;
  readonly extra?: readonly string[];
}

export interface E2eHarness {
  readonly script_dir: string;
  readonly daemon_log: string;
  readonly bin: string;
  readonly work: string;
  readonly state_dir: string;
  readonly base_env: Record<string, string>;
  readonly state: { permit: string };
  step(name: string): void;
  fail(message: string): never;
  assert(cond: boolean, message: string): void;
  sleep(ms: number): Promise<void>;
  run(args: readonly string[], opts?: RunOpts): RunResult;
  must(args: readonly string[], opts?: RunOpts): string;
  parseJson(text: string): unknown;
  jget(text: string, path: string): unknown;
  jstr(text: string, path: string): string;
  errorCodeOf(text: string): string;
  expectRc(wantRc: number, wantCode: string, args: readonly string[], opts?: RunOpts): RunResult;
  expectReject(args: readonly string[], opts?: RunOpts): RunResult;
  assertField(text: string, path: string, want: string): void;
  assertJsonContains(text: string, field: string, needle: string): void;
  assertParked(text: string): void;
  startDaemon(logPath: string, args: readonly string[]): void;
  daemonAlive(): boolean;
  waitUp(logPath: string): Promise<void>;
  waitDown(): Promise<void>;
  finish(main: () => Promise<void>, logPaths: readonly string[], extraDirs: readonly string[]): Promise<void>;
  copyExample(dirs: readonly string[], files: readonly string[]): void;
  rootPermit(): string;
  grantArgs(opts: GrantOpts): readonly string[];
  grant(opts: GrantOpts): { readonly permit_id: string; readonly token: string };
}

export const createE2eHarness = (opts: {
  readonly label: string;
  readonly example_dir: string;
  readonly work_prefix: string;
}): E2eHarness => {
  const scriptDir = dirname(opts.example_dir);
  const bin = resolveCapcliBin(scriptDir, opts.label);
  const work = makeE2eWork(opts.work_prefix);
  const stateDir = join(work, ".capcli");
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "CAPCLI_ENDPOINT" && key !== "CAPCLI_PERMIT") baseEnv[key] = value;
  }
  const state = { permit: "" };
  let stepName = "boot";
  let daemon: ChildProcess | null = null;
  let daemonExited: Promise<void> | null = null;
  let lastOut = "";
  let lastErr = "";

  const step = (name: string): void => {
    stepName = name;
    process.stdout.write(`${opts.label} e2e: ${name}\n`);
  };
  const fail = (message: string): never => {
    throw new Error(`${opts.label} e2e failed at step ${stepName}: ${message}\n--- stdout ---\n${lastOut}\n--- stderr ---\n${lastErr}`);
  };
  const assert = (cond: boolean, message: string): void => {
    if (!cond) fail(message);
  };
  const sleep = async (ms: number): Promise<void> => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
  };
  const run = (args: readonly string[], runOpts: RunOpts = {}): RunResult => {
    const env: Record<string, string> = { ...baseEnv, CAPCLI_STATE_DIR: runOpts.state_dir ?? stateDir, ...runOpts.env };
    const effectivePermit = runOpts.permit ?? state.permit;
    if (effectivePermit !== "") env["CAPCLI_PERMIT"] = effectivePermit;
    const result = spawnSync(bin, [...args], {
      cwd: runOpts.cwd ?? work,
      encoding: "utf8",
      env,
      input: runOpts.input ?? "",
      maxBuffer: 64 * 1024 * 1024,
    });
    lastOut = result.stdout ?? "";
    lastErr = result.stderr ?? "";
    if (result.error) fail(`spawn ${args.join(" ")} failed: ${result.error.message}`);
    return { rc: result.status ?? 1, stdout: lastOut, stderr: lastErr };
  };
  const must = (args: readonly string[], runOpts: RunOpts = {}): string => {
    const result = run(args, runOpts);
    if (result.rc !== 0) fail(`capcli ${args.join(" ")} exited ${result.rc}`);
    return result.stdout;
  };
  const parseJson = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return fail(`invalid JSON payload: ${text.slice(0, 400)}`);
    }
  };
  const jget = (text: string, path: string): unknown => {
    let current: unknown = parseJson(text);
    for (const key of path.split(".")) {
      if (Array.isArray(current)) current = current[Number(key)];
      else if (isRecord(current)) current = current[key];
      else return fail(`missing ${path} in payload: ${text.slice(0, 400)}`);
    }
    if (current === undefined) return fail(`missing ${path} in payload: ${text.slice(0, 400)}`);
    return current;
  };
  const jstr = (text: string, path: string): string => {
    const value = jget(text, path);
    if (typeof value !== "string") return fail(`${path} is not a string in payload: ${text.slice(0, 400)}`);
    return value;
  };
  const errorCodeOf = (text: string): string => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && typeof parsed["code"] === "string") return parsed["code"];
    } catch {
      return "";
    }
    return "";
  };
  const expectRc = (wantRc: number, wantCode: string, args: readonly string[], runOpts: RunOpts = {}): RunResult => {
    const jsonMode = args.some((arg, idx) => arg === "--format=json" || (arg === "--format" && args[idx + 1] === "json"));
    const result = run(args, runOpts);
    const code = jsonMode ? errorCodeOf(result.stdout) : errorCodeOf(result.stderr) || errorCodeOf(result.stdout);
    if (result.rc !== wantRc || code !== wantCode || (jsonMode && result.stderr !== ""))
      fail(`expect_rc mismatch: want rc=${wantRc} code=${wantCode} got rc=${result.rc} code=${code || "<none>"} args=${args.join(" ")}`);
    return result;
  };
  const expectReject = (args: readonly string[], runOpts: RunOpts = {}): RunResult => {
    const result = run(args, runOpts);
    if (result.rc === 0 || errorCodeOf(result.stdout) === "" || result.stderr !== "")
      fail(`expect_reject mismatch: got rc=${result.rc} code=${errorCodeOf(result.stdout) || "<none>"} args=${args.join(" ")}`);
    return result;
  };
  const assertField = (text: string, path: string, want: string): void => {
    const got = String(jget(text, path));
    if (got !== want) fail(`assert_field mismatch: ${path} want=${want} got=${got} payload=${text.slice(0, 400)}`);
  };
  const assertJsonContains = (text: string, field: string, needle: string): void => {
    const value = String(jget(text, field));
    if (!value.includes(needle)) fail(`${field} missing ${needle}: ${value}`);
  };
  const assertParked = (text: string): void => {
    const waitStatus = String(jget(text, "wait_status"));
    if (!waitStatus.startsWith("parked_") && waitStatus !== "timeout")
      fail(`wait_status not parked: ${waitStatus} payload=${text.slice(0, 400)}`);
  };
  const daemonAlive = (): boolean => daemon !== null && daemon.exitCode === null && daemon.signalCode === null;
  const startDaemon = (logPath: string, args: readonly string[]): void => {
    const fd = openSync(logPath, "w");
    const env: Record<string, string> = { ...baseEnv, CAPCLI_STATE_DIR: stateDir };
    if (state.permit !== "") env["CAPCLI_PERMIT"] = state.permit;
    daemon = spawn(bin, [...args], { cwd: work, env, stdio: ["ignore", fd, fd] });
    const child = daemon;
    daemonExited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
      child.once("error", () => resolveExit());
    });
    closeSync(fd);
  };
  const waitDown = async (): Promise<void> => {
    if (daemon === null || daemonExited === null) return;
    const exited = daemonExited;
    const child = daemon;
    const deadline = Date.now() + 30_000;
    while (daemonAlive() && Date.now() < deadline) await sleep(100);
    if (daemonAlive()) {
      child.kill();
      await sleep(1_000);
    }
    if (daemonAlive()) child.kill("SIGKILL");
    await exited;
    daemon = null;
    daemonExited = null;
  };
  const waitUp = async (logPath: string): Promise<void> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (!daemonAlive()) fail(`daemon died during wait_up; log:\n${readFileSync(logPath, "utf8")}`);
      if (!readFileSync(logPath, "utf8").includes('rpc="')) {
        if (Date.now() >= deadline) fail(`wait_up timed out after 30s; log:\n${readFileSync(logPath, "utf8")}`);
        await sleep(100);
        continue;
      }
      const result = run(["status", "--format", "json"]);
      if (result.rc === 0) {
        try {
          const parsed: unknown = JSON.parse(result.stdout);
          if (isRecord(parsed) && parsed["can_invoke_now"] === true) return;
        } catch {
          void 0;
        }
      }
      if (Date.now() >= deadline) fail(`wait_up timed out after 30s; log:\n${readFileSync(logPath, "utf8")}`);
      await sleep(100);
    }
  };
  const cleanup = async (extraDirs: readonly string[]): Promise<void> => {
    if (daemonAlive()) run(["down"]);
    await waitDown();
    await removeTree(work);
    for (const dir of extraDirs) await removeTree(dir);
  };
  const finish = async (main: () => Promise<void>, logPaths: readonly string[], extraDirs: readonly string[]): Promise<void> => {
    try {
      await main();
      await cleanup(extraDirs);
      process.stdout.write(`${opts.label} e2e: ok\n`);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      for (const logPath of logPaths) {
        if (existsSync(logPath))
          process.stderr.write(`--- ${logPath} (tail) ---\n${readFileSync(logPath, "utf8").split("\n").slice(-200).join("\n")}\n`);
      }
      try {
        await cleanup(extraDirs);
      } catch (cleanupErr) {
        process.stderr.write(`${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}\n`);
      }
      process.exit(1);
    }
  };
  const copyExample = (dirs: readonly string[], files: readonly string[]): void => {
    for (const dir of dirs) cpSync(join(scriptDir, dir), join(work, dir), { recursive: true });
    for (const file of files) copyFileSync(join(scriptDir, file), join(work, file));
  };
  const rootPermit = (): string => {
    const token = readFileSync(join(stateDir, "private", "keys", "root.key"), "utf8").trim();
    state.permit = token;
    return token;
  };
  const grantArgs = (grantOpts: GrantOpts): readonly string[] => [
    "permit",
    "grant",
    "--principal",
    grantOpts.principal,
    "--scope-key",
    grantOpts.scope_key,
    ...(grantOpts.turn_budget === undefined ? [] : ["--turn-budget", String(grantOpts.turn_budget)]),
    ...(grantOpts.extra ?? []),
    "--rights",
    grantOpts.rights,
    "--format",
    "json",
  ];
  const grant: E2eHarness["grant"] = (grantOpts) => {
    const json = must(grantArgs(grantOpts));
    return { permit_id: jstr(json, "permit_id"), token: jstr(json, "token") };
  };
  return {
    script_dir: scriptDir,
    daemon_log: join(work, ".e2e.daemon.log"),
    copyExample,
    rootPermit,
    grantArgs,
    grant,
    bin,
    work,
    state_dir: stateDir,
    base_env: baseEnv,
    state,
    step,
    fail,
    assert,
    sleep,
    run,
    must,
    parseJson,
    jget,
    jstr,
    errorCodeOf,
    expectRc,
    expectReject,
    assertField,
    assertJsonContains,
    assertParked,
    startDaemon,
    daemonAlive,
    waitUp,
    waitDown,
    finish,
  };
};
