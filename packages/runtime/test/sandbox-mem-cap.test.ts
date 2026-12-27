import { describe, expect, test } from "bun:test";
import { prepareServerSpawn } from "../src/index.js";
import type { ServerSpawnDeps, ServerSpawnInput } from "../src/index.js";

const base: ServerSpawnInput = {
  profile: "isolated",
  serverId: "graph",
  cmd: ["/state/private/extensions/graph/entry.js"],
  cwd: "/state/private/servers/graph",
  env: { PATH: "/usr/bin" },
  dataDir: "/state/private/servers/graph",
  readOnlyPaths: ["/state/private/extensions/graph"],
  writePaths: ["/state/private/servers/graph"],
  network: "none",
};

const codeOf = (err: unknown): string | undefined => {
  const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
  const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
  return typeof code === "string" ? code : undefined;
};

const linuxDeps = (tools: Readonly<Record<string, string>>, warnings: string[] = []): ServerSpawnDeps => ({
  platform: "linux",
  which: (name) => tools[name] ?? null,
  exists: () => true,
  probe: async () => "bind",
  warn: (line) => warnings.push(line),
});

describe("prepareServerSpawn maxMemMb and extension read-only bind", () => {
  test("linux isolated applies prlimit --as from maxMemMb and ro-binds the extension dir", async () => {
    const plan = await prepareServerSpawn({
      ...base,
      maxMemMb: 256,
      deps: linuxDeps({ bwrap: "/usr/bin/bwrap", prlimit: "/usr/bin/prlimit" }),
    });
    const joined = plan.cmd.join(" ");
    expect(plan.cmd[0]).toBe("/usr/bin/bwrap");
    expect(joined).toContain("--ro-bind /state/private/extensions/graph /state/private/extensions/graph");
    expect(joined).toContain("--bind /state/private/servers/graph /state/private/servers/graph");
    expect(joined).toContain("/usr/bin/prlimit --fsize=1073741824 --nofile=256 --as=268435456 /state/private/extensions/graph/entry.js");
    expect(joined).toContain("--ro-bind /usr/bin/prlimit /usr/bin/prlimit");
    expect(joined).not.toContain("--share-net");
  });

  test("linux isolated without maxMemMb keeps the default prlimit cap when prlimit exists", async () => {
    const plan = await prepareServerSpawn({ ...base, deps: linuxDeps({ bwrap: "/usr/bin/bwrap", prlimit: "/usr/bin/prlimit" }) });
    expect(plan.cmd.join(" ")).toContain("--as=4294967296");
  });

  test("linux isolated with maxMemMb and missing prlimit fails loudly, never downgrades", async () => {
    const err = await prepareServerSpawn({
      ...base,
      maxMemMb: 256,
      deps: linuxDeps({ bwrap: "/usr/bin/bwrap" }),
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
    expect(String(err)).toContain("prlimit not found");
    expect(String(err)).toContain("max_mem_mb=256");
  });

  test("linux isolated without maxMemMb and missing prlimit still plans without a cap wrapper", async () => {
    const plan = await prepareServerSpawn({ ...base, deps: linuxDeps({ bwrap: "/usr/bin/bwrap" }) });
    expect(plan.cmd.join(" ")).not.toContain("prlimit");
    expect(plan.cmd[plan.cmd.length - 1]).toBe("/state/private/extensions/graph/entry.js");
  });

  test("darwin isolated emits a structured stderr warning and read-only extension rules", async () => {
    const warnings: string[] = [];
    const plan = await prepareServerSpawn({
      ...base,
      maxMemMb: 512,
      deps: {
        platform: "darwin",
        which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
        exists: () => true,
        probe: async () => null,
        warn: (line) => warnings.push(line),
      },
    });
    expect(warnings.length).toBe(1);
    const parsed: unknown = JSON.parse(warnings[0] ?? "{}");
    expect(parsed).toMatchObject({
      level: "warn",
      event: "server_mem_cap_unenforced",
      server_id: "graph",
      profile: "isolated",
      platform: "darwin",
      max_mem_mb: 512,
    });
    const joined = plan.cmd.join(" ");
    expect(joined).toContain('(subpath "/state/private/extensions/graph")');
    expect(joined).toContain('(allow file-map-executable (subpath "/state/private/extensions/graph"))');
    expect(joined).toContain("(deny network*)");
  });

  test("darwin isolated without maxMemMb emits no warning", async () => {
    const warnings: string[] = [];
    await prepareServerSpawn({
      ...base,
      deps: {
        platform: "darwin",
        which: (name) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
        exists: () => true,
        probe: async () => null,
        warn: (line) => warnings.push(line),
      },
    });
    expect(warnings).toEqual([]);
  });

  test("win32 isolated throws E_SANDBOX_UNAVAILABLE with or without maxMemMb", async () => {
    for (const maxMemMb of [undefined, 256]) {
      const err = await prepareServerSpawn({
        ...base,
        ...(maxMemMb !== undefined ? { maxMemMb } : {}),
        deps: { platform: "win32", warn: () => undefined },
      }).catch((e: unknown) => e);
      expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
    }
  });

  test("embedded linux wraps with prlimit when available and warns when missing", async () => {
    const warnings: string[] = [];
    const capped = await prepareServerSpawn({
      ...base,
      profile: "embedded",
      maxMemMb: 128,
      deps: linuxDeps({ prlimit: "/usr/bin/prlimit" }, warnings),
    });
    expect(capped.sandboxed).toBe(false);
    expect(capped.cmd).toEqual(["/usr/bin/prlimit", "--as=134217728", "/state/private/extensions/graph/entry.js"]);
    expect(warnings).toEqual([]);

    const uncapped = await prepareServerSpawn({
      ...base,
      profile: "embedded",
      maxMemMb: 128,
      deps: linuxDeps({}, warnings),
    });
    expect(uncapped.cmd).toEqual(base.cmd);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("server_mem_cap_unenforced");
  });

  test("embedded darwin and win32 warn instead of pretending to enforce the cap", async () => {
    for (const platform of ["darwin", "win32"]) {
      const warnings: string[] = [];
      const plan = await prepareServerSpawn({
        ...base,
        profile: "embedded",
        maxMemMb: 64,
        deps: { platform, warn: (line) => warnings.push(line) },
      });
      expect(plan.cmd).toEqual(base.cmd);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain(`"platform":"${platform}"`);
    }
  });

  test("rejects invalid maxMemMb, uid, and gid", async () => {
    for (const maxMemMb of [0, -1, 1.5, Number.NaN]) {
      const err = await prepareServerSpawn({ ...base, maxMemMb, deps: linuxDeps({ bwrap: "/usr/bin/bwrap" }) }).catch((e: unknown) => e);
      expect(codeOf(err)).toBe("E_CONTRACT_VIOLATION");
      expect(String(err)).toContain("maxMemMb must be a positive integer");
    }
    const uidErr = await prepareServerSpawn({ ...base, uid: -1, deps: linuxDeps({ bwrap: "/usr/bin/bwrap" }) }).catch((e: unknown) => e);
    expect(String(uidErr)).toContain("uid must be a non-negative integer");
    const gidErr = await prepareServerSpawn({ ...base, gid: 1.5, deps: linuxDeps({ bwrap: "/usr/bin/bwrap" }) }).catch((e: unknown) => e);
    expect(String(gidErr)).toContain("gid must be a non-negative integer");
  });
});
