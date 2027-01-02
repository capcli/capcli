import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerSupervisor } from "@capcli/engine";
import { readLatestBundleSha } from "../src/bundle-export.wire.js";
import { restartBundlePeers } from "../src/daemon-runtime.wire.js";

describe("surface bundle byte integrity", () => {
  test("readLatestBundleSha ignores mtime: touched old bundle does not become latest", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-latest-sha-"));
    try {
      const bundles = join(dir, "bundles");
      const shaA = "a".repeat(64);
      const shaB = "b".repeat(64);
      mkdirSync(join(bundles, shaA), { recursive: true });
      writeFileSync(join(bundles, shaA, "registry.json"), "{}");
      expect(readLatestBundleSha(bundles)).toBe(shaA);
      mkdirSync(join(bundles, shaB), { recursive: true });
      writeFileSync(join(bundles, shaB, "registry.json"), "{}");
      writeFileSync(join(bundles, shaA, "registry.json"), "{}");
      expect(readLatestBundleSha(bundles)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("restartBundlePeers attempts every peer even when one restart fails", async () => {
    const attempted: string[] = [];
    const supervisor: ServerSupervisor = {
      state_dir: "/tmp",
      token: "test-token",
      profile: "embedded",
      projections: async () => [],
      query_route: async () => ({ items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" }),
      sql_view_query: async () => ({
        items: [],
        pagination: { has_more: false, next_cursor: null },
        view_sha256: "0".repeat(64),
        result_sha256: "0".repeat(64),
        read_epoch: 0,
        taint: "clean",
      }),
      repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
      vault_scan: async () => ({ leaked: false }),
      vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
      vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
      vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
      server_config: (id: string) => ({
        id,
        kind: "io",
        data_dir: `private/servers/${id}`,
        read_after_write: false,
        max_restart_attempts: 5,
      }),
      restart_server: async (id: string) => {
        attempted.push(id);
        if (id === "io") throw new Error("io peer down");
      },
      stop: async () => undefined,
    };
    await expect(restartBundlePeers(supervisor, [])).rejects.toThrow("io peer down");
    expect(attempted).toEqual(["io", "sql_view"]);
  });
});
