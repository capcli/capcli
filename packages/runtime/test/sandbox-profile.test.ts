import { describe, expect, test } from "bun:test";
import { prepareServerSpawn } from "../src/index.js";

const base = {
  serverId: "io",
  cmd: ["/opt/capcli/capcli", "__svc", "io"],
  cwd: "/state/private/servers/io",
  env: { PATH: "/usr/bin" },
  dataDir: "/state/private/servers/io",
  readOnlyPaths: ["/state/private/capcli.db", "/state/private/instance.json"],
  writePaths: ["/state/private/vault"],
  socketPaths: ["/state/private/bus.sock"],
};

const codeOf = (err: unknown): string | undefined => {
  const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
  const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
  return typeof code === "string" ? code : undefined;
};

describe("prepareServerSpawn platform injection", () => {
  test("win32 isolated throws E_SANDBOX_UNAVAILABLE", async () => {
    const err = await prepareServerSpawn({ ...base, profile: "isolated", deps: { platform: "win32" } }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
  });

  test("embedded is unsandboxed on every platform", async () => {
    for (const platform of ["win32", "darwin", "linux"]) {
      const plan = await prepareServerSpawn({ ...base, profile: "embedded", deps: { platform } });
      expect(plan.sandboxed).toBe(false);
      expect(plan.cmd).toEqual(base.cmd);
    }
  });

  test("linux isolated io policy shares net and binds ro/rw paths", async () => {
    const plan = await prepareServerSpawn({
      ...base,
      profile: "isolated",
      network: "host",
      deps: {
        platform: "linux",
        which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
        exists: () => true,
        probe: async () => "bind",
      },
    });
    expect(plan.sandboxed).toBe(true);
    expect(plan.cmd[0]).toBe("/usr/bin/bwrap");
    expect(plan.cmd).toContain("--share-net");
    expect(plan.cmd.join(" ")).toContain("--ro-bind /state/private/capcli.db /state/private/capcli.db");
    expect(plan.cmd.join(" ")).toContain("--bind /state/private/vault /state/private/vault");
    expect(plan.cmd.join(" ")).toContain("--bind /state/private/bus.sock /state/private/bus.sock");
  });

  test("linux isolated view policy has no shared net", async () => {
    const plan = await prepareServerSpawn({
      ...base,
      serverId: "sql_view",
      profile: "isolated",
      network: "none",
      writePaths: [],
      deps: {
        platform: "linux",
        which: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : null),
        exists: () => true,
        probe: async () => "fresh",
      },
    });
    expect(plan.cmd).not.toContain("--share-net");
    expect(plan.cmd).toContain("--unshare-all");
  });

  test("darwin isolated network allow only for host policy", async () => {
    const deps = {
      platform: "darwin",
      which: (name: string) => (name === "sandbox-exec" ? "/usr/bin/sandbox-exec" : null),
      exists: () => true,
      probe: async () => null,
    };
    const io = await prepareServerSpawn({ ...base, profile: "isolated", network: "host", deps });
    expect(io.cmd[0]).toBe("/usr/bin/sandbox-exec");
    expect(io.cmd.join(" ")).toContain("(allow network*)");
    expect(io.cmd.join(" ")).toContain('(subpath "/state/private/vault")');
    const view = await prepareServerSpawn({ ...base, profile: "isolated", network: "none", writePaths: [], deps });
    expect(view.cmd.join(" ")).toContain("(deny network*)");
    expect(view.cmd.join(" ")).not.toContain("(allow network*)");
  });

  test("linux isolated probe failure without setpriv throws typed, never downgrades", async () => {
    const err = await prepareServerSpawn({
      ...base,
      profile: "isolated",
      network: "host",
      deps: {
        platform: "linux",
        which: () => null,
        exists: () => true,
        probe: async () => null,
      },
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_SANDBOX_UNAVAILABLE");
  });
});
