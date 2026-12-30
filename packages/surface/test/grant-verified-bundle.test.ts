import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openEngineStore, readRuntimeMeta } from "@capcli/engine";
import { readLatestBundleSha } from "../src/bundle-dir.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { dispatchVerb } from "../src/lifecycle.wire.js";
import type { LocalSurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const DOC_CELL = `
import { cell, s } from "@capcli/sdk";
export default cell("doc").doc("Tenant document cell.").summary("Docs v1").partitioned("id")
.state(s.object({ id: s.string(), title: s.string(), owner: s.ref("note") }))
.messages({
  put: { schema: s.object({ id: s.string(), title: s.string() }), requireClean: true, transitions: [["null","open"],["open","open"]] },
})
.handlers({
  put: ({ctx,payload}) => [ctx.mutate({ id: payload.id, title: payload.title, owner: "n1" })],
})
.fixtures((f)=>[f.turn({ name:"put_happy", golden:true, state:null, message:"put", payload:{id:"d1",title:"t1"}, expectEffects:[{kind:"Mutate"}] })])
.build();
`;
const NOTE_CELL = `
import { cell, s } from "@capcli/sdk";
export default cell("note").doc("Tenant note cell.").summary("Notes").partitioned("id")
.state(s.object({ id: s.string(), body: s.string() }))
.messages({ put: { schema: s.object({ id: s.string() }), requireClean: true, transitions: [["null","open"],["open","open"]] } })
.handlers({ put: ({ctx,payload}) => [ctx.mutate({ id: payload.id, body: "note-body" })] })
.fixtures((f)=>[f.turn({ name:"put_happy", golden:true, state:null, message:"put", payload:{id:"n0"}, expectEffects:[{kind:"Mutate"}] })])
.build();
`;

const noRpc = {
  invokeControlVerb: async (): Promise<never> => {
    throw new Error("no rpc in grant verified bundle test");
  },
};

const strField = (value: unknown, key: string): string => {
  if (typeof value !== "object" || value === null) return "";
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : "";
};

const outcomeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "OK";
  } catch (err) {
    const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
    const remedy = strField(diagnostic, "remedy") || (err instanceof Error ? err.message : String(err));
    return `${strField(diagnostic, "code")} ${remedy}`;
  }
};

describe("permit grant against latest verified staged bundle", () => {
  test("verify then grant then apply bootstrap order, mtime-blind", async () => {
    const ws = mkdtempSync(join(tmpdir(), "capcli-grant-verified-"));
    roots.push(ws);
    const ctx: LocalSurfaceContext = {
      mode: "local",
      workspaceDir: ws,
      stateDir: join(ws, ".capcli"),
      storePath: join(ws, ".capcli", "private", "capcli.db"),
      isTty: false,
      hostUid: process.getuid?.(),
    };
    const init = await runInitVerb(ctx, { seed: true }, [], noRpc);
    expect(init.ok).toBe(true);
    mkdirSync(join(ws, "cells"), { recursive: true });
    writeFileSync(join(ws, "cells", "doc.ts"), DOC_CELL);
    writeFileSync(join(ws, "cells", "note.ts"), NOTE_CELL);
    const rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
    const grant = (rights: readonly string[]) =>
      dispatchVerb(
        ctx,
        {
          verb: "permit",
          positional: ["grant"],
          options: { permit: rootToken, rights: [...rights], principal: "agent", turnBudget: 50, scopeKey: "tenant_acme" },
        },
        noRpc,
      );
    const verify = async (): Promise<string> => {
      const result = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
      expect(result.ok).toBe(true);
      const sha = result.data["bundle_sha256"];
      if (typeof sha !== "string") throw new Error("verify returned no bundle_sha256");
      return sha;
    };
    const meta = () => {
      const store = openEngineStore({
        dbPath: ctx.storePath,
        mustExist: true,
        policy: { kind: "existing", workspaceDir: ws, stateDir: ctx.stateDir },
      });
      try {
        return readRuntimeMeta(store);
      } finally {
        store.close();
      }
    };

    expect(await outcomeOf(grant(["emit:doc.*"]))).toContain("unknown right");
    expect((await grant(["verify", "apply"])).ok).toBe(true);

    const sha1 = await verify();
    expect(meta().active_bundle_sha).toBeNull();
    expect(meta().verified_bundle_sha).toBe(sha1);
    expect((await grant(["emit:doc.*", "view:doc"])).ok).toBe(true);
    expect(await outcomeOf(grant(["emit:nosuch.msg"]))).toContain("unknown right");

    rmSync(join(ws, "cells", "doc.ts"));
    const sha2 = await verify();
    expect(sha2).not.toBe(sha1);
    const bundlesDir = join(ctx.stateDir, "public", "bundles");
    expect(
      readdirSync(bundlesDir)
        .filter((name) => /^[0-9a-f]{64}$/.test(name))
        .sort(),
    ).toEqual([sha1, sha2].sort());
    expect(readLatestBundleSha(bundlesDir)).toBeNull();
    const future = new Date(Date.now() + 86_400_000);
    utimesSync(join(bundlesDir, sha1, "registry.json"), future, future);
    expect(meta().verified_bundle_sha).toBe(sha2);
    expect((await grant(["emit:note.*"])).ok).toBe(true);
    expect(await outcomeOf(grant(["emit:doc.*"]))).toContain("unknown right");

    rmSync(join(bundlesDir, sha2), { recursive: true, force: true });
    expect((await grant(["verify"])).ok).toBe(true);
    expect(await outcomeOf(grant(["emit:note.*"]))).not.toBe("OK");

    expect(await verify()).toBe(sha2);
    const apply = await dispatchVerb(ctx, { verb: "apply", positional: [], options: { permit: rootToken } }, noRpc);
    expect(apply.data["outcome"]).toBe("applied");
    expect(meta().active_bundle_sha).toBe(sha2);
  }, 120_000);
});
