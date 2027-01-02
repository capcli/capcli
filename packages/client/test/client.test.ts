import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgv, rpcTlsOptionsFromWire } from "../src/index.js";

const runOf = (argv: readonly string[], opts?: { readonly allow_missing_required?: boolean }) => {
  const action = parseArgv(argv, opts);
  if (action.kind !== "run") throw new Error(`expected run, got ${action.kind}`);
  return action.invocation;
};

const tmpRoots: string[] = [];
const binPath = join(import.meta.dir, "..", "..", "cli", "src", "remote-bin.wire.ts");

const bunBin = (): string => {
  const candidates = [Bun.which("bun"), Bun.which("bun.exe"), process.execPath].filter(
    (candidate): candidate is string => candidate !== null && candidate.length > 0,
  );
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined)
    throw new Error(`no existing bun executable among ${candidates.join(", ") || "(none)"}; install bun or add it to PATH`);
  return found;
};

const makeTmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-client-"));
  tmpRoots.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

async function runBin(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<{ readonly exit_code: number; readonly stdout: string; readonly stderr: string }> {
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "CAPCLI_ENDPOINT" && key !== "CAPCLI_PERMIT") baseEnv[key] = value;
  }
  const proc = Bun.spawn([bunBin(), binPath, ...args], {
    cwd,
    env: { ...baseEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit_code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exit_code, stdout, stderr };
}

describe("capcli-remote bin", () => {
  test("help and version work offline", async () => {
    const cwd = makeTmp();
    const help = await runBin(["--help"], cwd, {});
    expect(help.exit_code).toBe(0);
    expect(help.stdout).toContain("Usage: capcli-remote [--format <compact|json|human>] [--state-dir <path>] <verb> [args] [flags]");
    expect(help.stdout).not.toContain("\n  init ");
    expect(help.stdout).not.toContain("\n  up ");
    expect(help.stdout).toContain("init and up are unavailable in capcli-remote");
    const initHelp = await runBin(["help", "init"], cwd, {});
    expect(initHelp.exit_code).toBe(0);
    expect(initHelp.stdout).toContain("capcli-remote init — unavailable");
    const version = await runBin(["--version"], cwd, {});
    expect(version.exit_code).toBe(0);
    expect(version.stdout).toContain("capcli 1.0.0");
  });

  test("remote verb without endpoint fails with typed guidance", async () => {
    const cwd = makeTmp();
    const result = await runBin(["status"], cwd, {});
    expect(result.exit_code).toBe(6);
    expect(`${result.stdout}\n${result.stderr}`).toContain("requires a daemon endpoint");
    expect(`${result.stdout}\n${result.stderr}`).toContain("--rpc-addr");
    expect(`${result.stdout}\n${result.stderr}`).toContain("CAPCLI_ENDPOINT");
    expect(`${result.stdout}\n${result.stderr}`).toContain(".capcli-root");
    expect(`${result.stdout}\n${result.stderr}`).toContain("--env <profile>");
  });

  test("remote verb runs against a stub HTTP endpoint", async () => {
    const cwd = makeTmp();
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        requests.push(await req.text());
        return Response.json({
          outcome: "OK",
          exit_code: 0,
          frame: {
            kind: "snapshot",
            token: null,
            text: "stub-status-ok",
            json: JSON.stringify({ stub: "status-ok" }),
          },
        });
      },
    });
    try {
      const result = await runBin(["status", "--rpc-addr", `http://127.0.0.1:${server.port}`, "--format", "json"], cwd, {});
      expect(result.exit_code).toBe(0);
      expect(result.stdout).toContain("status-ok");
      expect(requests.length).toBe(1);
      expect(requests[0]).toContain('"kind":"transport"');
      expect(requests[0]).toContain('"command":"status"');
    } finally {
      await server.stop(true);
    }
  });
});

describe("rpc tls flags", () => {
  test("up parses https rpc addr with tls material", () => {
    const shell = runOf([
      "up",
      "--rpc-addr",
      "https://127.0.0.1:9443",
      "--rpc-tls-cert",
      "cert.pem",
      "--rpc-tls-key",
      "key.pem",
      "--rpc-tls-ca",
      "ca.pem",
      "--rpc-allow-plaintext-nonloopback",
    ]);
    expect(shell.wire_args["rpc_addr"]).toBe("https://127.0.0.1:9443");
    expect(rpcTlsOptionsFromWire(shell.wire_args)).toEqual({
      cert: "cert.pem",
      key: "key.pem",
      ca: "ca.pem",
      allow_plaintext_nonloopback: true,
    });
  });

  test("up rejects unpaired tls material and https without tls", () => {
    expect(() => runOf(["up", "--rpc-addr", "http://127.0.0.1:9443", "--rpc-tls-cert", "cert.pem"])).toThrow(/must be supplied together/);
    expect(() => runOf(["up", "--rpc-addr", "https://127.0.0.1:9443"])).toThrow(/without --rpc-tls-cert/);
  });
});
