import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  canonicalizeJcs,
} from "@capcli/protocol";
import { putBlob } from "../src/blob.wire.js";
import { ensureBundleSigningKey, localBundleSigningKeyPath } from "../src/bundle-trust.wire.js";
import { computeModuleDigestCore } from "../src/bundle.wire.js";
import { emitContractsDtsCore } from "../src/contracts.core.js";
import type { ClaimedTurnContext, EngineExecDeps, MirrorBinding } from "../src/engine.types.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";
import { readSafeRetireMetrics } from "../src/metrics.wire.js";
import { encodeMirrorHeadCore } from "../src/mirror.core.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "../src/mirror.wire.js";
import { pendingApplies } from "../src/pending-apply.wire.js";
import { parseS3ListXmlCore } from "../src/s3.core.js";
import { inImmediateTxn, withReadonlyViewDb } from "../src/store.wire.js";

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
      credentials: { access_key_id: "ak", secret_access_key: "sk", region: "us-east-1" },
      now_ms: () => 2_000,
      transport: async (req) =>
        req.method === "GET"
          ? { status: 200, headers: { etag: "etag1" }, body: encodeMirrorHeadCore(head) }
          : { status: 200, headers: { etag: "etag2" }, body: new Uint8Array() },
    },
  };
};

describe("sealed EngineStore", () => {
  test("sealed store shape; readonly view and PendingApplyRepo gates work", () => {
    const store = openLive("seal", false);
    try {
      expect("session" in store).toBe(false);
      expect("txn" in store).toBe(false);
      expect("caches" in store).toBe(false);
      expect(Object.keys(store)).toEqual(["db_path"]);
      expect(withReadonlyViewDb(store, (db) => db.get<{ id: number }>("SELECT id FROM runtime_meta WHERE id = 1")?.id)).toBe(1);
      expect(codeOf(() => withReadonlyViewDb(store, (db) => db.run("UPDATE runtime_meta SET write_seq = 99 WHERE id = 1")))).not.toBe(
        "NO_ERROR",
      );
      const seqBefore = withReadonlyViewDb(
        store,
        (db) => db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq,
      );
      const inserted = pendingApplies(store).insert(
        {
          id: "p1",
          root_id: "r",
          bundle_sha256: "a".repeat(64),
          base_bundle_sha: null,
          env: "sim",
          change_class: "tightening",
          proposed_by: "t",
          created_at: 0,
          status: "pending",
        },
        1,
      );
      expect(inserted.created_at).toBe(1);
      expect(pendingApplies(store).list("pending")).toHaveLength(1);
      expect(pendingApplies(store).count_for_root("r")).toBe(1);
      expect(pendingApplies(store).refresh_base("p1", "b".repeat(64), 2).base_bundle_sha).toBe("b".repeat(64));
      expect(pendingApplies(store).transition("p1", "approved", 3).status).toBe("approved");
      expect(
        withReadonlyViewDb(store, (db) => db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq),
      ).toBe(seqBefore);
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
          pendingApplies(store2).insert(
            {
              id: "p1",
              root_id: "r",
              bundle_sha256: "a".repeat(64),
              base_bundle_sha: null,
              env: "sim",
              change_class: "tightening",
              proposed_by: "t",
              created_at: 0,
              status: "pending",
            },
            1,
          ),
        ),
      ).toBe(DiagCode.E_MIRROR_FENCED);
      expect(pendingApplies(store2).list()).toHaveLength(0);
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
      pendingApplies(store).insert(
        {
          id: "p1",
          root_id: "r",
          bundle_sha256: "a".repeat(64),
          base_bundle_sha: null,
          env: "sim",
          change_class: "tightening",
          proposed_by: "t",
          created_at: 0,
          status: "pending",
        },
        1,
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
  test("tokenizer: comments, processing instructions, and quoted attributes carry no elements", () => {
    expect(
      parseS3ListXmlCore(
        `<?xml version="1.0" encoding="UTF-8"?><!-- <Key>forged</Key> --><ListBucketResult xmlns="urn:x" note="a&gt;b &lt;Key&gt;forged&lt;/Key&gt;"><Contents><Key>real</Key></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`,
      ),
    ).toEqual({ keys: ["real"], continuationToken: null });
    expect(parseS3ListXmlCore("<ListBucketResult><Contents><Key/></Contents></ListBucketResult>")).toEqual({
      keys: [""],
      continuationToken: null,
    });
  });
  test("tokenizer fail-closed fixtures", () => {
    const bad = [
      "<ListBucketResult><Contents><x:Key>k</x:Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key><Nested>k</Nested></Key></Contents></ListBucketResult>",
      "<ListBucketResult><IsTruncated>false</IsTruncated><IsTruncated>true</IsTruncated></ListBucketResult>",
      "junk<ListBucketResult></ListBucketResult>",
      "<ListBucketResult></ListBucketResult><ListBucketResult></ListBucketResult>",
      "<ListBucketResult><!-- <Key>k</Key> --!></ListBucketResult>",
      "<ListBucketResult><Contents><Key a=1>k</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key a='1' a='2'>k</Key></Contents></ListBucketResult>",
      "<ListBucketResult><Contents><Key>a]]>b</Key></Contents></ListBucketResult>",
      "<Other><Contents><Key>k</Key></Contents></Other>",
      "<ListBucketResult><Contents><Key>k</Key></Contents>",
    ];
    for (const xml of bad) expect(codeOf(() => parseS3ListXmlCore(xml))).toBe(DiagCode.E_MIRROR_IO);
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
      {
        mode: "isolated",
        mirror: null,
        vault_scan: async () => ({ leaked: false }),
        sql_view_query: async () => {
          throw new Error("no sql view in test");
        },
        require_vault_scan: true,
      },
      {
        mode: "embedded",
        mirror: null,
        vault_scan: null,
        sql_view_query: async () => ({
          items: [],
          pagination: { has_more: false, next_cursor: null },
          view_sha256: "0".repeat(64),
          result_sha256: "0".repeat(64),
          read_epoch: 0,
        }),
        require_vault_scan: false,
      },
      { mode: "governance_snapshot", mirror: null, vault_scan: null, sql_view_query: null, require_vault_scan: false },
    ];
    expect(deps.map((d) => d.mode)).toEqual(["isolated", "embedded", "governance_snapshot"]);
    const ctx: ClaimedTurnContext = {
      cell_type: "c",
      cell_mode: "singleton",
      partition_key: "_singleton",
      cell_taint: "clean",
      last_ts: 0,
      pre_state_json: null,
      pre_state_status: null,
      allowed_transitions: [],
      permit_scope_key: "t",
      permit_rights: [],
      permit_revoked: false,
      permit_paused_until: null,
      permit_budget: 1,
      permit_expires_at: null,
      root_revoked: false,
      root_budget: 1,
      corr_turn_count: 0,
      turn_budget_ceiling: null,
      max_attempts: 1,
      wire_bytes_ceiling: 1,
      fence_spec: null,
      live_epoch: 0,
      state_schema: null,
      input_schema: null,
      outbound_schemas: {},
      io_request_schemas: {},
      required_rights: [],
      require_clean: false,
      signal_taint: "clean",
      signal_scope_key: "t",
      prefetch_defs: [],
      topic_subscribers: {},
      partitioned_by_cell: {},
      cell_schema_vers: {},
      vault_refs: [],
    };
    expect(ctx.cell_type).toBe("c");
  });
});

describe("engine-owned bundle custody and contracts", () => {
  test("ensureBundleSigningKey mints once, preserves existing key, private mode", () => {
    const dir = makeDir("signing-key");
    const keyPath = ensureBundleSigningKey(dir);
    expect(keyPath).toBe(localBundleSigningKeyPath(dir));
    const first = readFileSync(keyPath, "utf8");
    expect(first).toContain("PRIVATE KEY");
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(ensureBundleSigningKey(dir)).toBe(keyPath);
    expect(readFileSync(keyPath, "utf8")).toBe(first);
  });

  test("computeModuleDigestCore is order-insensitive and LF-normalized", () => {
    const enc = new TextEncoder();
    const a = computeModuleDigestCore([
      { rel_path: "b.ts", bytes: enc.encode("x\r\ny\r") },
      { rel_path: "a.ts", bytes: enc.encode("z\n") },
    ]);
    const b = computeModuleDigestCore([
      { rel_path: "a.ts", bytes: enc.encode("z\n") },
      { rel_path: "b.ts", bytes: enc.encode("x\ny\n") },
    ]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test("emitContractsDtsCore hides private module entities from public audience", () => {
    const obj: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
    const cell = (messages: RegistryCellEntry["messages"]): RegistryCellEntry => ({
      doc: "cell",
      schema_ver: 1,
      concurrency: { mode: "singleton" },
      indexes: [],
      required_rights: [],
      state_schema: null,
      transitions: {},
      messages,
      subscribes: {},
      prefetch: {},
      refs: [],
      outbound_edges: [],
      fixtures: [],
    });
    const registry: RegistryJson = {
      bundle_sha256: "a".repeat(64),
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      cells: {
        app: cell({ go: { schema: obj, require_clean: true } }),
        kb__node: cell({ create: { schema: obj, require_clean: true } }),
        kb__secret: cell({ record: { schema: obj, require_clean: true } }),
      },
      views: {},
      resources: {},
      modules: [
        {
          id: "kb",
          source: "modules/kb",
          sha256: "b".repeat(64),
          exports: { cells: ["kb__node"], views: [], external_views: [], resources: [] },
        },
      ],
    };
    const pub = emitContractsDtsCore(registry, { kind: "public" });
    expect(pub).toContain('"app.go"');
    expect(pub).toContain('"kb__node.create"');
    expect(pub).not.toContain("kb__secret");
    const mod = emitContractsDtsCore(registry, { kind: "module", module_id: "kb" });
    expect(mod).toContain('"kb__secret.record"');
  });
});
