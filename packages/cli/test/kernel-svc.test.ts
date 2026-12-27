import { describe, expect, test } from "bun:test";
import { EXIT_CODES } from "@capcli/protocol";
import type { SurfaceContext } from "@capcli/surface";
import { SVC_NAMES, readSvcEnv, runSvcMain } from "../src/svc.wire.js";

const ctx: SurfaceContext = {
  mode: "local",
  workspaceDir: "/tmp/capcli-svc-test",
  stateDir: "/tmp/capcli-svc-test/.capcli",
  storePath: "/tmp/capcli-svc-test/.capcli/private/capcli.db",
  isTty: false,
};

describe("__svc multi-call dispatch", () => {
  test("names are io|view|surface", () => {
    expect(SVC_NAMES).toEqual(["io", "view", "surface"]);
  });

  test("unknown and surface entries fail typed without spawning", async () => {
    expect(await runSvcMain(["__svc", "nope"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc", "surface"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc", "gov"], ctx)).toBe(EXIT_CODES.ERROR);
  });

  test("env contract defaults derive from the state dir", () => {
    const env = readSvcEnv(ctx.stateDir);
    expect(env.stateDir.length).toBeGreaterThan(0);
    expect(typeof env.kernelSocket).toBe("string");
    expect(typeof env.chanSocket).toBe("string");
  });
});
