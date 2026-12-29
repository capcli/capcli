import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineStore } from "@capcli/engine";
import { authenticatePermit, grantPermit, initRuntimeMeta, matchPermitRightCore } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import type { VerbResult } from "@capcli/protocol";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { runPermitVerb } from "../src/permit.wire.js";
import { assertGrantableRightsCore } from "../src/rights.core.js";
import type { SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG = JSON.stringify({
  env: "sim",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "embedded",
  servers: [],
});

interface Harness {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
}

const makeHarness = (): Harness => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-fs-ext-rights-"));
  roots.push(dir);
  const stateDir = join(dir, ".capcli");
  const storePath = join(stateDir, "private", "capcli.db");
  const store = openEngineStore({ dbPath: storePath, policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_fs_ext_rights", CONFIG);
  return {
    store,
    ctx: { mode: "local", workspaceDir: dir, stateDir, storePath, isTty: false, hostUid: process.getuid?.() },
  };
};

const seedHuman = (store: EngineStore, scopeKey: string, rights: readonly string[]): string =>
  grantPermit(store, {
    root_id: "root_fs_ext",
    principal: "human",
    taint: "clean",
    scope_key: scopeKey,
    rights,
    turn_budget: 100,
  }).token;

const grantViewJournal = (h: Harness, grantorToken: string): Promise<VerbResult> =>
  runPermitVerb(h.store, h.ctx, "grant", "", {
    permit: grantorToken,
    rights: ["view:journal"],
    scopeKey: "tenant_a",
    principal: "agent",
    turnBudget: 10,
  });

const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

describe("fs-ext view:journal grantability", () => {
  test("root grants view:journal scoped to tenant_a; granted permit passes matchPermitRightCore", async () => {
    const h = makeHarness();
    try {
      const rootToken = seedHuman(h.store, "*", ["*"]);
      const granted = await grantViewJournal(h, rootToken);
      expect(granted.data["scope_key"]).toBe("tenant_a");
      expect(granted.data["rights"]).toEqual(["view:journal"]);
      const token = granted.data["token"];
      if (typeof token !== "string") throw new Error("expected granted token");
      const auth = authenticatePermit(h.store, { bearerToken: token }, Date.now());
      expect(auth.scope_key).toBe("tenant_a");
      expect(auth.rights).toEqual(["view:journal"]);
      expect(matchPermitRightCore(auth.rights, "view:journal")).toBe(true);
      expect(matchPermitRightCore(auth.rights, "view:inbox")).toBe(false);
    } finally {
      h.store.close();
    }
  });

  test("non-root grantor without view:journal or view:* cannot grant it", async () => {
    const h = makeHarness();
    try {
      const grantorToken = seedHuman(h.store, "tenant_a", ["view:inbox"]);
      expect(await codeOf(() => grantViewJournal(h, grantorToken))).toBe(DiagCode.E_PERMISSION_DENIED);
      expect(() => assertGrantableRightsCore(null, ["view:inbox"], ["view:journal"], matchPermitRightCore)).toThrow(
        /cannot delegate unheld right view:journal/,
      );
    } finally {
      h.store.close();
    }
  });

  test("view:journal holder and view:* superset holder can grant view:journal", async () => {
    const h = makeHarness();
    try {
      const holderToken = seedHuman(h.store, "tenant_a", ["view:journal"]);
      const fromHolder = await grantViewJournal(h, holderToken);
      expect(fromHolder.data["rights"]).toEqual(["view:journal"]);
      expect(fromHolder.data["scope_key"]).toBe("tenant_a");

      const supersetToken = seedHuman(h.store, "tenant_a", ["view:*"]);
      const fromSuperset = await grantViewJournal(h, supersetToken);
      expect(fromSuperset.data["rights"]).toEqual(["view:journal"]);
      const token = fromSuperset.data["token"];
      if (typeof token !== "string") throw new Error("expected granted token");
      const auth = authenticatePermit(h.store, { bearerToken: token }, Date.now());
      expect(auth.rights).toEqual(["view:journal"]);
      expect(matchPermitRightCore(auth.rights, "view:journal")).toBe(true);
    } finally {
      h.store.close();
    }
  });
});
