import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { runInitVerb } from "../src/init.wire.js";
import type { LocalSurfaceContext, RemoteControlRpc } from "../src/surface.types.js";

const noRpc: RemoteControlRpc = {
  invokeControlVerb: async () => {
    throw new Error("rpc unavailable in test");
  },
};

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const spec = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "probe", version: "1" },
  servers: [{ url: "http://127.0.0.1:8080" }],
  paths: {
    "/echo": {
      post: {
        operationId: "echo",
        requestBody: {
          content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
        },
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } },
          },
        },
      },
    },
  },
});
const ctxFor = (workspaceDir: string): LocalSurfaceContext => ({
  mode: "local",
  workspaceDir,
  stateDir: join(workspaceDir, ".capcli"),
  storePath: join(workspaceDir, ".capcli", "private", "capcli.db"),
  isTty: false,
});
const codeOf = async <T>(promise: Promise<T>): Promise<string> => {
  try {
    await promise;
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

describe("init resource --openapi local file", () => {
  test("workspace-relative and absolute local paths load; escape is rejected", async () => {
    const root = mkdtempSync(join(tmpdir(), "capcli-init-openapi-"));
    roots.push(root);
    const workspace = join(root, "ws");
    mkdirSync(join(workspace, "specs"), { recursive: true });
    writeFileSync(join(workspace, "spec.json"), spec);
    writeFileSync(join(workspace, "specs", "nested.json"), spec);
    writeFileSync(join(root, "outside.json"), spec);

    const relative = await runInitVerb(ctxFor(workspace), { openapi: "spec.json", ops: ["echo"] }, ["resource", "probe_api"], noRpc);
    expect(relative.data["resource_id"]).toBe("probe_api");
    expect(existsSync(join(workspace, "resources", "probe_api.ts"))).toBe(true);

    // Native absolute path (C:\... on win32, /... on POSIX) inside the
    // workspace loads; a nested path with native separators loads too.
    const absolute = await runInitVerb(
      ctxFor(workspace),
      { openapi: join(workspace, "spec.json"), ops: ["echo"] },
      ["resource", "probe_abs"],
      noRpc,
    );
    expect(absolute.data["resource_id"]).toBe("probe_abs");
    const nested = await runInitVerb(
      ctxFor(workspace),
      { openapi: join("specs", "nested.json"), ops: ["echo"] },
      ["resource", "probe_nested"],
      noRpc,
    );
    expect(nested.data["resource_id"]).toBe("probe_nested");
    const nestedAbs = await runInitVerb(
      ctxFor(workspace),
      { openapi: join(workspace, "specs", "nested.json"), ops: ["echo"] },
      ["resource", "probe_nested_abs"],
      noRpc,
    );
    expect(nestedAbs.data["resource_id"]).toBe("probe_nested_abs");

    expect(
      await codeOf(runInitVerb(ctxFor(workspace), { openapi: "../outside.json", ops: ["echo"] }, ["resource", "probe_esc"], noRpc)),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    if (process.platform === "win32")
      expect(
        await codeOf(runInitVerb(ctxFor(workspace), { openapi: "..\\outside.json", ops: ["echo"] }, ["resource", "probe_esc_win"], noRpc)),
      ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(
      await codeOf(
        runInitVerb(ctxFor(workspace), { openapi: join(root, "outside.json"), ops: ["echo"] }, ["resource", "probe_esc2"], noRpc),
      ),
    ).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});
