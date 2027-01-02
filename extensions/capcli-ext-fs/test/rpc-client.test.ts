import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJcsObject } from "@capcli/protocol";
import { createRpcInvoker, fetchBundleSchema } from "../src/rpc-client.wire.js";

const invoker = () => createRpcInvoker({ endpoint: "/nonexistent/capcli.sock", permit_token: "permit-token", env: {} });

describe("rpc client payload decoding", () => {
  test("emit payload rejects hostile fields before transport", async () => {
    await expect(invoker().invoke("emit", { target: "buyer.register" })).rejects.toThrow("emit payload must carry");
    await expect(
      invoker().invoke("emit", { target: "", payload: {}, expected_epoch: 0, dedup_key: "d", intent: "create" }),
    ).rejects.toThrow("emit target must be a non-empty string");
    await expect(
      invoker().invoke("emit", { target: "buyer.register", payload: {}, expected_epoch: -1, dedup_key: "d", intent: "create" }),
    ).rejects.toThrow("emit expected_epoch must be an integer >= 0");
    await expect(
      invoker().invoke("emit", {
        target: "buyer.register",
        payload: {},
        expected_epoch: 0,
        dedup_key: "d",
        intent: "create",
        bogus: true,
      }),
    ).rejects.toThrow('unknown emit payload key "bogus"');
  });

  test("query payload rejects hostile fields before transport", async () => {
    await expect(invoker().invoke("query", { view: "", params: {} })).rejects.toThrow("query view must be a non-empty string");
    await expect(invoker().invoke("query", { view: "buyer_list", params: [] })).rejects.toThrow("query params must be a plain object");
    await expect(invoker().invoke("query", { view: "buyer_list", params: {}, bogus: 1 })).rejects.toThrow(
      'unknown query payload key "bogus"',
    );
  });
});

describe("rpc client transport without the client package", () => {
  test("package and import closure carry no client or dyffr dependency", () => {
    const pkg: unknown = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    if (!isJcsObject(pkg) || !isJcsObject(pkg["dependencies"])) throw new Error("package.json dependencies must be an object");
    expect(Object.keys(pkg["dependencies"]).sort()).toEqual(["@capcli/protocol", "@capcli/runtime", "@capcli/wire", "yaml"]);
    for (const dir of ["src", "test", "scripts"]) {
      for (const name of readdirSync(join(import.meta.dir, "..", dir))) {
        const text = readFileSync(join(import.meta.dir, "..", dir, name), "utf8");
        expect(text.includes(["@capcli", "client"].join("/"))).toBe(false);
        expect(text.includes(["@dyffr", "contracts"].join("/"))).toBe(false);
      }
    }
  });

  test("control verb, query, and emit round-trip over a unix socket; unreachable endpoint is not-sent upstream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-ext-fs-rpc-"));
    const sock = join(dir, "capcli.sock");
    const seen: string[] = [];
    const server = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString();
        if (!buf.includes("\n")) return;
        const line = buf.slice(0, buf.indexOf("\n"));
        seen.push(line);
        const parsed: unknown = JSON.parse(line);
        if (!isJcsObject(parsed)) throw new Error("rpc request must be an object");
        if (parsed["kind"] === "control") {
          socket.end(`${JSON.stringify({ state_modified: false, data: { bundle_sha256: null, cells: {}, views: {} } })}\n`);
          return;
        }
        const input = parsed["input"];
        const frame =
          isJcsObject(input) && input["command"] === "query"
            ? { items: [{ id: "acct_1" }] }
            : { commit_seq: 7, state_epoch: 1, wait_status: "settled" };
        socket.end(`${JSON.stringify({ outcome: "OK", exit_code: 0, frame: { json: JSON.stringify(frame) }, render_entities: [] })}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    try {
      const rpc = createRpcInvoker({ endpoint: sock, permit_token: "permit-token", env: {} });
      expect(await fetchBundleSchema(rpc)).toEqual({ bundle_sha256: null, cells: {}, views: {} });
      expect(await rpc.invoke("query", { view: "buyer_list", params: {} })).toEqual([{ id: "acct_1" }]);
      expect(
        await rpc.invoke("emit", { target: "buyer.register", payload: {}, expected_epoch: 0, dedup_key: "d", intent: "create" }),
      ).toMatchObject({ commit_seq: 7 });
      expect(seen).toHaveLength(3);
      expect(seen[0]).toContain('"kind":"control"');
      expect(seen[0]).toContain('"verb":"bundle.schema"');
    } finally {
      server.close();
    }
    const dead = createRpcInvoker({ endpoint: join(dir, "missing.sock"), permit_token: "permit-token", env: {} });
    await expect(dead.invoke("bundle.schema", {})).rejects.toMatchObject({ code: "E_IO_UPSTREAM" });
    await expect(dead.invoke("bundle.schema", {})).rejects.toThrow(/request not sent/);
  });
});
