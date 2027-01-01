import { afterAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type SchemaNode,
  canonicalizeJcs,
  encodeBase64Pure,
  hmacSha256HexPure,
  sha256HexPure,
  utf8Bytes,
} from "@capcli/protocol";
import { finalizeTurnExecution } from "../src/dispatch-commit.wire.js";
import { collectTurnSecretLeafStringsCore } from "../src/dispatch-exec.core.js";
import { runDispatchTick } from "../src/dispatch.wire.js";
import type { ClaimedTurnContext, EngineExecDeps } from "../src/driver.types.js";
import { grantPermit } from "../src/permit.wire.js";
import { collectSecretLeafStrings, scrubSecretLeafStrings } from "../src/schema-redact.core.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withReadonlyViewDb, withStoreDb } from "../src/store-txn.wire.js";
import type { EngineStore, SignalRow } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-wo07b-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("pure crypto parity with node:crypto", () => {
  const payloads: readonly string[] = [
    "",
    "abc",
    ...[55, 56, 64, 119, 128, 1000].map((n) => "a".repeat(n)),
    "é".repeat(28),
    "é".repeat(64),
    "🔐".repeat(40),
    `tax-${"ü".repeat(200)}-ref`,
  ];
  test("sha256HexPure matches FIPS vectors and node:crypto at padding boundaries", () => {
    expect(sha256HexPure("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256HexPure("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    for (const payload of payloads) {
      expect(sha256HexPure(payload)).toBe(createHash("sha256").update(payload, "utf8").digest("hex"));
    }
  });
  test("hmacSha256HexPure matches RFC 4231 vectors and node:crypto across key and message boundaries", () => {
    expect(hmacSha256HexPure("\x0b".repeat(20), "Hi There")).toBe("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
    expect(hmacSha256HexPure("Jefe", "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
    const keys = ["", "k", "k".repeat(63), "k".repeat(64), "k".repeat(65), "é".repeat(64), "🔑".repeat(40)];
    for (const key of keys) {
      for (const payload of payloads) {
        expect(hmacSha256HexPure(key, payload)).toBe(createHmac("sha256", key).update(payload, "utf8").digest("hex"));
      }
    }
  });
  test("encodeBase64Pure matches Buffer base64 for every residue and UTF-8 bytes", () => {
    for (let n = 0; n <= 130; n += 1) {
      const bytes = utf8Bytes("a".repeat(n));
      expect(encodeBase64Pure(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
    for (const payload of payloads) {
      const bytes = utf8Bytes(payload);
      expect(encodeBase64Pure(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
    expect(encodeBase64Pure(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("+//+");
  });
});

const secretString: SchemaNode = { kind: "primitive", primitive: "string", meta: { secret: true } };
const plainString: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const obj = (properties: Readonly<Record<string, SchemaNode>>, secret = false): SchemaNode => ({
  kind: "object",
  properties,
  required: [],
  additional_properties: false,
  meta: secret ? { secret: true } : {},
});

describe("collectSecretLeafStrings and scrubSecretLeafStrings", () => {
  test("nested, array, ancestor-secret, and wrapped secret leaves are collected", () => {
    const schema = obj({
      buyer: obj({ tax_ref: secretString, name: plainString }),
      tokens: { kind: "array", items: secretString, meta: {} },
      vault_blob: obj({ inner: plainString, deep: obj({ leaf: plainString }) }, true),
      maybe: { kind: "optional", inner: { kind: "nullable", inner: secretString, meta: { secret: true } }, meta: {} },
      empty: secretString,
      short: secretString,
    });
    const leaves = collectSecretLeafStrings(
      {
        buyer: { tax_ref: "TAX-998877", name: "Ada" },
        tokens: ["tok-alpha-1", "tok-beta-2"],
        vault_blob: { inner: "blob-inner-1", deep: { leaf: "blob-leaf-2" } },
        maybe: "wrapped-secret-3",
        empty: "",
        short: "ab",
      },
      schema,
    );
    expect([...leaves].sort()).toEqual(
      ["TAX-998877", "ab", "blob-inner-1", "blob-leaf-2", "tok-alpha-1", "tok-beta-2", "wrapped-secret-3"].sort(),
    );
    expect(scrubSecretLeafStrings("tax=TAX-998877 tok=tok-alpha-1 name=Ada", leaves)).toBe("tax=[REDACTED] tok=[REDACTED] name=Ada");
  });
  test("short and empty leaves do not redact unrelated text; exact short log is redacted", () => {
    expect(scrubSecretLeafStrings("about a banana", ["ab", ""])).toBe("about a banana");
    expect(scrubSecretLeafStrings("ab", ["ab"])).toBe("[REDACTED]");
    expect(scrubSecretLeafStrings("anything", [""])).toBe("anything");
    expect(collectSecretLeafStrings({ a: "" }, obj({ a: secretString }))).toEqual([]);
    expect(collectSecretLeafStrings("plain", null)).toEqual([]);
  });
  test("overlapping leaves scrub longest first with no suffix residue", () => {
    expect(scrubSecretLeafStrings("value secret-longer-value end", ["secret-longer", "secret-longer-value"])).toBe("value [REDACTED] end");
  });
  test("secret leaves from effects are collected through turn schemas", () => {
    const ctx = turnCtx(obj({ tax_ref: secretString, status: plainString }));
    const leaves = collectTurnSecretLeafStringsCore(ctx, { tax_ref: "INPUT-SECRET-1" }, { tax_ref: "STATE-SECRET-2" }, [
      { kind: "Mutate", mode: "set", next_state: { tax_ref: "EFFECT-SECRET-3", status: "open" } },
      { kind: "Send", target: "order.create", payload: { tax_ref: "SEND-SECRET-4" } },
    ]);
    expect([...leaves].sort()).toEqual(["EFFECT-SECRET-3", "INPUT-SECRET-1", "SEND-SECRET-4", "STATE-SECRET-2"].sort());
  });
});

const turnCtx = (schema: SchemaNode): ClaimedTurnContext => ({
  cell: {
    cellType: "order",
    cellMode: "singleton",
    partitionKey: "_singleton",
    taint: "clean",
    lastTs: 0,
    preStateJson: null,
    preStateStatus: null,
    allowedTransitions: [],
  },
  permit: { scopeKey: "tenant", rights: ["*"], revoked: false, pausedUntil: null, budget: 100, expiresAt: null },
  root: { revoked: false, budget: 100 },
  budget: { corrTurnCount: 0, turnBudgetCeiling: null, maxAttempts: 3, wireBytesCeiling: 65_536 },
  fence: { spec: null, liveEpoch: 0 },
  schemas: { state: schema, input: schema, outbound: { "order.create": schema }, ioRequest: {} },
  routing: {
    requiredRights: [],
    requireClean: false,
    signalTaint: "clean",
    signalScopeKey: "tenant",
    prefetchDefs: [],
    topicSubscribers: {},
    partitionedByCell: {},
    cellSchemaVers: {},
    vaultRefs: [],
  },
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

const openStore = (dir: string): EngineStore => {
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_wo07b", CONFIG);
  return store;
};

const journalLogs = (store: EngineStore): readonly string[] =>
  withReadonlyViewDb(store, (db) => db.all<{ logs_json: string }>("SELECT logs_json FROM journal ORDER BY seq").map((r) => r.logs_json));

describe("ctx.log secret redaction before journal persistence", () => {
  test("finalize scrubs schema secret leaves and vault-redacted text from logs_json", async () => {
    const store = openStore(makeDir());
    try {
      const schema = obj({ buyer: obj({ tax_ref: secretString }), status: plainString });
      const signal: SignalRow = {
        id: "sig_log",
        target: "order.create",
        target_cell: null,
        partition_key: "_singleton",
        payload_ref: canonicalizeJcs({ buyer: { tax_ref: "TAX-INPUT-111" }, status: "open" }),
        permit_id: "perm_1",
        root_id: "perm_1",
        scope_key: "tenant",
        corr_id: "corr_log",
        causation_id: null,
        cancel_key: null,
        deliver_at: 1_000,
        idempotency_key: "idem_sig_log",
        priority: "WORK",
        schema_ver: 1,
        precondition_json: null,
        taint: "clean",
        status: "leased",
        leased_until: null,
        attempts: 1,
        audit_meta_json: null,
      };
      withStoreDb(store, "rw", (db) => {
        db.run(
          `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
            deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
           VALUES (?, ?, NULL, ?, ?, ?, 'tenant', ?, NULL, NULL, 1000, ?, 'WORK', 1, NULL, 'clean', 1, NULL, 'leased', NULL, '_singleton')`,
          [signal.id, signal.target, signal.payload_ref, signal.permit_id, signal.root_id, signal.corr_id, signal.idempotency_key],
        );
      });
      const deps: EngineExecDeps = {
        mode: "embedded",
        mirror: null,
        vaultScan: async (text) =>
          text.includes("vault-token-999")
            ? { leaked: true, confidence: "high", kind: "raw", redacted: text.replaceAll("vault-token-999", "[REDACTED]") }
            : { leaked: false },
        sqlViewQuery: async () => {
          throw new Error("no sql view in finalize fixture");
        },
        requireVaultScan: false,
      };
      const result = await finalizeTurnExecution({
        store,
        deps,
        sig: signal,
        turnCtx: turnCtx(schema),
        turnInput: {
          state: { buyer: { tax_ref: "TAX-STATE-222" }, status: "open" },
          message: "create",
          payload: { buyer: { tax_ref: "TAX-INPUT-111" }, status: "open" },
          prefetched_views: {},
          ctx: {
            ts: 1_000,
            scope_key: "tenant",
            taint: "clean",
            corr_id: "corr_log",
            epoch: 0,
            partition_key: "_singleton",
            permit_id: "perm_1",
            signal_id: "sig_log",
          },
        },
        prefetched: {},
        registry: null,
        output: {
          effects: [{ kind: "Mutate", mode: "set", next_state: { buyer: { tax_ref: "TAX-EFFECT-333" }, status: "open" } }],
          logs: ["TAX-INPUT-111", "state TAX-STATE-222 effect TAX-EFFECT-333 vault vault-token-999 plain"],
        },
        turnStart: 1_000,
        durationMs: 1,
      });
      expect(result.committed).toBe(1);
      const logs = journalLogs(store);
      expect(logs).toEqual(['["[REDACTED]","state [REDACTED] effect [REDACTED] vault [REDACTED] plain"]']);
    } finally {
      store.close();
    }
  });

  test("live dispatch turn logging state.buyer.tax_ref stores [REDACTED] in journal.logs_json", async () => {
    const dir = makeDir();
    const bundleDir = join(dir, "bundle");
    mkdirSync(join(bundleDir, "cells"), { recursive: true });
    writeFileSync(
      join(bundleDir, "cells", "order.js"),
      `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const taxRef = input.payload.buyer.tax_ref;
const prior = input.state?.buyer?.tax_ref ?? "none";
process.stdout.write(JSON.stringify({
  effects: [{ kind: "Mutate", mode: "set", next_state: { buyer: { tax_ref: taxRef }, status: "open" } }],
  logs: [taxRef, "prior " + prior],
}));
`,
    );
    const store = openStore(dir);
    try {
      const schema = {
        kind: "object",
        properties: {
          buyer: {
            kind: "object",
            properties: { tax_ref: { kind: "primitive", primitive: "string", meta: { secret: true } } },
            required: [],
            additional_properties: false,
            meta: {},
          },
          status: { kind: "primitive", primitive: "string", meta: {} },
        },
        required: [],
        additional_properties: false,
        meta: {},
      };
      const sha64 = "b".repeat(64);
      const registryJson = canonicalizeJcs({
        bundle_sha256: sha64,
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: {
          order: {
            schema_ver: 1,
            concurrency: { mode: "singleton" },
            required_rights: [],
            state_schema: schema,
            transitions: {
              create: [
                ["init", "open"],
                ["open", "open"],
              ],
            },
            messages: { create: { schema, require_clean: false } },
            subscribes: {},
            prefetch: {},
          },
        },
        views: {},
        resources: {},
      });
      withStoreDb(store, "rw", (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          [sha64, registryJson],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
      });
      const grant = grantPermit(store, {
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 100,
      });
      const insertSignal = (id: string, taxRef: string): void => {
        withStoreDb(store, "rw", (db) => {
          db.run(
            `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
              deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
             VALUES (?, 'order.create', NULL, ?, ?, ?, 'tenant', ?, NULL, NULL, 1000, ?, 'WORK', 1, NULL, 'clean', 0, NULL, 'queued', NULL, NULL)`,
            [
              id,
              canonicalizeJcs({ buyer: { tax_ref: taxRef }, status: "open" }),
              grant.permit_id,
              grant.permit_id,
              `corr_${id}`,
              `idem_${id}`,
            ],
          );
        });
      };
      const deps: EngineExecDeps = {
        mode: "embedded",
        mirror: null,
        vaultScan: async () => ({ leaked: false }),
        sqlViewQuery: async () => {
          throw new Error("no sql view in dispatch fixture");
        },
        requireVaultScan: false,
      };
      insertSignal("sig_a", "TAX-LIVE-444");
      expect((await runDispatchTick(store, bundleDir, 2_000, undefined, deps)).committed).toBe(1);
      insertSignal("sig_b", "TAX-LIVE-555");
      expect((await runDispatchTick(store, bundleDir, 3_000, undefined, deps)).committed).toBe(1);
      const logs = journalLogs(store);
      expect(logs).toEqual(['["[REDACTED]","prior none"]', '["[REDACTED]","prior [REDACTED]"]']);
      expect(logs.join(" ")).not.toContain("TAX-LIVE");
    } finally {
      store.close();
    }
  });
});
