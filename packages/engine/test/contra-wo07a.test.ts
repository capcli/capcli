import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, canonicalizeJcs } from "@capcli/protocol";
import { putBlob } from "../src/blob.wire.js";
import type { ClaimedTurnContext, EngineExecDeps, MirrorBinding } from "../src/driver.types.js";
import { readSafeRetireMetrics } from "../src/metrics-table.wire.js";
import { encodeMirrorHeadCore } from "../src/mirror.core.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "../src/mirror.wire.js";
import { parseS3ListXmlCore } from "../src/s3.core.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { inImmediateTxn, withReadonlyViewDb, withTableOwnerDb } from "../src/store-txn.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-wo07a-${label}-`));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
  }
};
const configJson = (mirrorSync: boolean): string =>
  canonicalizeJcs({
    env: "sim",
    mirror_sync: mirrorSync,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: "mock" },
    endpoints: {},
    vault: { backend: "plaintext" },
    max_workers: 2,
    profile: "embedded",
    servers: [],
  });
const openLive = (label: string, mirrorSync: boolean) => {
  const dir = makeDir(label);
  mkdirSync(join(dir, "private"), { recursive: true });
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_wo07a", configJson(mirrorSync));
  return store;
};
const fakeBinding = (): MirrorBinding => {
  const head = {
    epoch: 1,
    holder_id: "inst_wo07a",
    gen: 0,
    wal_bytes: 0,
    base_key: "prefix/base/0000000000.sqlite.zst",
    heartbeat_ts: 1_000,
  };
  return {
    config: { uri: "s3://bucket/prefix" },
    lease: { head, etag: "etag1" },
    s3: {
      credentials: { accessKeyId: "ak", secretAccessKey: "sk", region: "us-east-1" },
      nowMs: () => 2_000,
      transport: async (req) =>
        req.method === "GET"
          ? { status: 200, headers: { etag: "etag1" }, body: encodeMirrorHeadCore(head) }
          : { status: 200, headers: { etag: "etag2" }, body: new Uint8Array() },
    },
  };
};

describe("sealed EngineStore", () => {
  test("no session or txn.withDb surface; readonly view and table owner gates work", () => {
    const store = openLive("seal", false);
    try {
      expect("session" in store).toBe(false);
      expect("withDb" in store.txn).toBe(false);
      expect(withReadonlyViewDb(store, (db) => db.get<{ id: number }>("SELECT id FROM runtime_meta WHERE id = 1")?.id)).toBe(1);
      expect(codeOf(() => withReadonlyViewDb(store, (db) => db.run("UPDATE runtime_meta SET write_seq = 99 WHERE id = 1")))).not.toBe(
        "NO_ERROR",
      );
      withTableOwnerDb(store, "pending_applies", "rw", (db) =>
        db.run(
          "INSERT INTO pending_applies (id, root_id, bundle_sha256, env, change_class, proposed_by, created_at, status) VALUES ('p1', 'r', ?, 'sim', 'x', 't', 1, 'pending')",
          ["a".repeat(64)],
        ),
      );
      expect(
        withTableOwnerDb(
          store,
          "pending_applies",
          "ro",
          (db) => db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pending_applies")?.cnt,
        ),
      ).toBe(1);
      expect(readSafeRetireMetrics(store)).toEqual({ queued_signals_by_cell: {}, pending_io_by_cell: {} });
    } finally {
      store.close();
    }
  });
});

describe("central mirror write gate", () => {
  test("mirror_sync write txn without lease fences on every write path including pending_applies", () => {
    const store = openLive("fence", true);
    try {
      expect(codeOf(() => inImmediateTxn(store, (db) => db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1")))).toBe(
        DiagCode.E_MIRROR_FENCED,
      );
    } finally {
      store.close();
    }
    const store2 = openLive("fence2", true);
    try {
      expect(
        codeOf(() =>
          withTableOwnerDb(store2, "pending_applies", "rw", (db) =>
            db.run(
              "INSERT INTO pending_applies (id, root_id, bundle_sha256, env, change_class, proposed_by, created_at, status) VALUES ('p1', 'r', ?, 'sim', 'x', 't', 1, 'pending')",
              ["a".repeat(64)],
            ),
          ),
        ),
      ).toBe(DiagCode.E_MIRROR_FENCED);
      expect(
        withTableOwnerDb(
          store2,
          "pending_applies",
          "ro",
          (db) => db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM pending_applies")?.cnt,
        ),
      ).toBe(0);
    } finally {
      store2.close();
    }
    const store3 = openLive("fence3", true);
    try {
      expect(
        codeOf(() =>
          putBlob({
            store: store3,
            bytes: new Uint8Array([1]),
            mime: "text/plain",
            allowedMime: ["text/plain"],
            maxBytes: 10,
            ref: { scope_key: "t", ref_kind: "test", ref_id: "x" },
            nowMs: 1,
          }),
        ),
      ).toBe(DiagCode.E_MIRROR_FENCED);
    } finally {
      store3.close();
    }
  });

  test("verified lease arms the gate; ship disarms it", async () => {
    const store = openLive("armed", true);
    try {
      const binding = fakeBinding();
      const lease = await assertMirrorFreshForWrite(store, binding, 2_000);
      inImmediateTxn(store, (db) => db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1"));
      withTableOwnerDb(store, "pending_applies", "immediate", (db) =>
        db.run(
          "INSERT INTO pending_applies (id, root_id, bundle_sha256, env, change_class, proposed_by, created_at, status) VALUES ('p1', 'r', ?, 'sim', 'x', 't', 1, 'pending')",
          ["a".repeat(64)],
        ),
      );
      await shipMirrorForWrite(store, binding, 3_000, lease);
      expect(codeOf(() => inImmediateTxn(store, () => 1))).toBe(DiagCode.E_MIRROR_FENCED);
    } finally {
      store.close();
    }
  });

  test("mirror_sync off writes pass; boot seeding a mirror_sync config is not self-fenced", () => {
    const store = openLive("off", false);
    try {
      expect(inImmediateTxn(store, () => 42)).toBe(42);
    } finally {
      store.close();
    }
  });
});

describe("blob native sha256", () => {
  test("10 MiB blob hash matches node crypto", () => {
    const store = openLive("blob", false);
    try {
      const bytes = new Uint8Array(10 * 1024 * 1024).fill(7);
      const sha = putBlob({
        store,
        bytes,
        mime: "application/octet-stream",
        allowedMime: ["application/octet-stream"],
        maxBytes: 20 * 1024 * 1024,
        ref: { scope_key: "t", ref_kind: "test", ref_id: "big" },
        nowMs: 1,
      });
      expect(sha).toBe(createHash("sha256").update(bytes).digest("hex"));
    } finally {
      store.close();
    }
  });
});

describe("parseS3ListXmlCore adversarial", () => {
  test("namespaces, entities, empty key, truncated token", () => {
    expect(
      parseS3ListXmlCore(
        `<s3:ListBucketResult xmlns:s3="urn:x"><s3:Contents><s3:Key>a&amp;b&#x2f;c&#47;d&apos;e&quot;f&lt;g&gt;</s3:Key></s3:Contents><s3:Contents><s3:Key></s3:Key></s3:Contents><s3:IsTruncated> true </s3:IsTruncated><s3:NextContinuationToken>tok&#38;1</s3:NextContinuationToken></s3:ListBucketResult>`,
      ),
    ).toEqual({ keys: [`a&b/c/d'e"f<g>`, ""], continuationToken: "tok&1" });
    expect(
      parseS3ListXmlCore(
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated></ListBucketResult>`,
      ),
    ).toEqual({
      keys: [],
      continuationToken: null,
    });
  });
  test("fail-closed fixtures", () => {
    const bad = [
      "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken></NextContinuationToken></ListBucketResult>",
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken/></ListBucketResult>",
      "<ListBucketResult><Contents><Key><![CDATA[k]]></Key></Contents></ListBucketResult>",
      `<!DOCTYPE x [<!ENTITY e "boom">]><ListBucketResult><Contents><Key>&e;</Key></Contents></ListBucketResult>`,
      "<ListBucketResult><Contents><Key>&nbsp;</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>a & b</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>&#0;</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>&#xD800;</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>&#x110000;</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>&#xZZ;</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>unclosed</Contents></ListBucketResult>",
      "<ListBucketResult><IsTruncated>yes</IsTruncated></ListBucketResult>",
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>a</NextContinuationToken><NextContinuationToken>b</NextContinuationToken></ListBucketResult>",
      "<Error><Code>AccessDenied</Code></Error>",
      "<ListBucketResult><Contents><x:Key>k</y:Key></Contents></ListBucketResult>",
    ];
    for (const xml of bad) expect(codeOf(() => parseS3ListXmlCore(xml))).toBe(DiagCode.E_MIRROR_IO);
  });
});

describe("driver contracts", () => {
  test("EngineExecDeps variants and ClaimedTurnContext sub-records construct", () => {
    const deps: readonly EngineExecDeps[] = [
      { mode: "isolated", mirror: null, vaultScan: async () => ({ leaked: false }), sqlViewQuery: null, requireVaultScan: true },
      {
        mode: "embedded",
        mirror: null,
        vaultScan: null,
        sqlViewQuery: async () => ({
          items: [],
          pagination: { has_more: false, next_cursor: null },
          view_sha256: "0".repeat(64),
          result_sha256: "0".repeat(64),
          read_epoch: 0,
        }),
        requireVaultScan: false,
      },
      { mode: "governance_snapshot", mirror: null, vaultScan: null, sqlViewQuery: null, requireVaultScan: false },
    ];
    expect(deps.map((d) => d.mode)).toEqual(["isolated", "embedded", "governance_snapshot"]);
    const ctx: ClaimedTurnContext = {
      cell: {
        cellType: "c",
        cellMode: "singleton",
        partitionKey: "_singleton",
        taint: "clean",
        lastTs: 0,
        preStateJson: null,
        preStateStatus: null,
        allowedTransitions: [],
      },
      permit: { scopeKey: "t", rights: [], revoked: false, pausedUntil: null, budget: 1, expiresAt: null },
      root: { revoked: false, budget: 1 },
      budget: { corrTurnCount: 0, turnBudgetCeiling: null, maxAttempts: 1, wireBytesCeiling: 1 },
      fence: { spec: null, liveEpoch: 0 },
      schemas: { state: null, input: null, outbound: {}, ioRequest: {} },
      routing: {
        requiredRights: [],
        requireClean: false,
        signalTaint: "clean",
        signalScopeKey: "t",
        prefetchDefs: [],
        topicSubscribers: {},
        partitionedByCell: {},
        cellSchemaVers: {},
        vaultRefs: [],
      },
    };
    expect(ctx.cell.cellType).toBe("c");
  });
});
