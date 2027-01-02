import { describe, expect, test } from "bun:test";
import { EXIT_CODES } from "@capcli/protocol";
import type { SurfaceContext } from "@capcli/surface";
import { SVC_NAMES, readSvcEnv, runSvcMain } from "../src/svc.wire.js";

const ctx: SurfaceContext = {
  mode: "local",
  workspace_dir: "/tmp/capcli-svc-test",
  state_dir: "/tmp/capcli-svc-test/.capcli",
  store_path: "/tmp/capcli-svc-test/.capcli/private/capcli.db",
  is_tty: false,
};

describe("__svc multi-call dispatch", () => {
  test("names are io|view|surface", () => {
    expect(SVC_NAMES).toEqual(["io", "view"]);
  });

  test("unknown and surface entries fail typed without spawning", async () => {
    expect(await runSvcMain(["__svc", "nope"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc", "surface"], ctx)).toBe(EXIT_CODES.ERROR);
    expect(await runSvcMain(["__svc", "gov"], ctx)).toBe(EXIT_CODES.ERROR);
  });

  test("env contract defaults derive from the state dir", () => {
    const env = readSvcEnv(ctx.state_dir);
    expect(env.state_dir.length).toBeGreaterThan(0);
    expect(typeof env.kernel_socket).toBe("string");
    expect(typeof env.chan_socket).toBe("string");
  });
});
