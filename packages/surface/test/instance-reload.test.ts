import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticatePermit, openEngineStore, readInstanceConfig } from "@capcli/engine";
import { createVaultCacheCore, writeVaultSecret } from "@capcli/io-server";
import { CapcliDomainError, DiagCode, isJcsObject, parseJcs } from "@capcli/protocol";
import { runInitVerb } from "../src/init.wire.js";
import { runPermitSecretReloadVerb } from "../src/permit.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc in instance reload test");
  },
};
const readInstanceJson = (path: string): Record<string, unknown> => {
  const parsed = parseJcs(readFileSync(path, "utf8"));
  if (!isJcsObject(parsed)) throw new Error("instance.json must be an object");
  return { ...parsed };
};
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "OK";
  } catch (err) {
    return err instanceof CapcliDomainError ? `${err.diagnostic.code} ${err.diagnostic.remedy}` : String(err);
  }
};

describe("instance.json explicit reload via init --refresh-surface", () => {
  test.serial("init then copied instance.json drifts until refresh reloads it; env and sim hand-edits stay rejected", async () => {
    const ws = mkdtempSync(join(tmpdir(), "capcli-instance-reload-"));
    roots.push(ws);
    const ctx: SurfaceContext = {
      mode: "local",
      workspace_dir: ws,
      state_dir: join(ws, ".capcli"),
      store_path: join(ws, ".capcli", "private", "capcli.db"),
      is_tty: false,
      host_uid: process.getuid?.(),
    };
    expect((await runInitVerb(ctx, { env: "sim" }, [], noRpc)).ok).toBe(true);
    const instancePath = join(ctx.state_dir, "private", "instance.json");
    const copied = readInstanceJson(instancePath);
    copied["endpoints"] = { stripe_api: { base_url: "https://api.stripe.com/v1", egress_hosts: ["api.stripe.com"] } };
    copied["max_workers"] = 4;
    writeFileSync(instancePath, JSON.stringify(copied, null, 2));
    expect(
      await codeOf(
        Promise.resolve().then(() =>
          openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir }),
        ),
      ),
    ).toContain(DiagCode.E_ENV_MISMATCH);
    expect(
      await codeOf(
        Promise.resolve().then(() =>
          openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir }),
        ),
      ),
    ).toContain("capcli init --refresh-surface");
    const refreshed = await runInitVerb(ctx, { refresh_surface: true }, [], noRpc);
    expect(refreshed.ok).toBe(true);
    expect(refreshed.data["instance_config_reloaded"]).toBe(true);
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir });
    try {
      const config = readInstanceConfig(store);
      expect(config.max_workers).toBe(4);
      expect(config.endpoints["stripe_api"]?.base_url).toBe("https://api.stripe.com/v1");
      writeVaultSecret(ctx.state_dir, "vault://stripe_sk", "sk_test", { backend: config.vault.backend }, createVaultCacheCore());
      const rootToken = readFileSync(join(ctx.state_dir, "private", "keys", "root.key"), "utf8");
      const auth = authenticatePermit(store, { bearer_token: rootToken, host_uid: ctx.host_uid }, Date.now());
      expect(await codeOf(runPermitSecretReloadVerb(store, auth, ctx, "vault://stripe_sk"))).toContain(DiagCode.E_IO_UPSTREAM);
    } finally {
      store.close();
    }
    const simEdit = readInstanceJson(instancePath);
    simEdit["sim"] = { mode: "dry-run" };
    writeFileSync(instancePath, JSON.stringify(simEdit, null, 2));
    expect(
      await codeOf(
        Promise.resolve().then(() =>
          openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir }),
        ),
      ),
    ).toContain(DiagCode.E_ENV_MISMATCH);
    expect((await runInitVerb(ctx, { refresh_surface: true }, [], noRpc)).ok).toBe(true);
    const envEdit = readInstanceJson(instancePath);
    envEdit["env"] = "prod";
    writeFileSync(instancePath, JSON.stringify(envEdit, null, 2));
    expect(
      await codeOf(
        Promise.resolve().then(() =>
          openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ctx.workspace_dir, state_dir: ctx.state_dir }),
        ),
      ),
    ).toContain(DiagCode.E_ENV_MISMATCH);
    expect(await codeOf(runInitVerb(ctx, { refresh_surface: true }, [], noRpc))).toContain(DiagCode.E_ENV_MISMATCH);
    expect(await codeOf(runInitVerb(ctx, { refresh_surface: true }, [], noRpc))).toContain("env is pinned at init");
  });
});
