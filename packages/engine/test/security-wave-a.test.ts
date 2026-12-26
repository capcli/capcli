import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type PermitGrantInput,
  type ResourceSpec,
  type SchemaNode,
  type TurnOutputEnvelope,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { admitSignal } from "../src/dispatch-admit.wire.js";
import { validateTurnOutputEffects } from "../src/dispatch-commit.core.js";
import type { ClaimedTurnContext } from "../src/driver.types.js";
import { runIoOutboxTick } from "../src/io.wire.js";
import { grantPermit } from "../src/permit.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withEngineDb } from "../src/store-txn.core.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { createVaultCacheCore } from "../src/vault-policy.core.js";
import { reloadVaultCache, writeVaultSecret } from "../src/vault.wire.js";
import { deriveWebhookDedupKeyCore } from "../src/webhook.core.js";
import { handleWebhookIngress } from "../src/webhook.wire.js";

const roots: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(async () => {
  for (const server of servers) await server.stop(true);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-wave-a-"));
  roots.push(dir);
  return dir;
};
const codeOf = <T>(fn: () => T): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};
const withEnv = (values: Readonly<Record<string, string | undefined>>, fn: () => void): void => {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};
const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additionalProperties: false, meta: {} };
const configJson = (endpoints: InstanceConfig["endpoints"] = {}): string =>
  JSON.stringify({
    env: "sim",
    mirror_sync: false,
    topology_mode: "standalone",
    journal_archive_mode: "disabled",
    sim: { mode: "sandbox" },
    endpoints,
    vault: { backend: "plaintext" },
    max_workers: 2,
  });
const openStore = (dir: string, config: string = configJson()) => {
  const store = openEngineStore({ dbPath: join(dir, "private", "capcli.db"), policy: { kind: "bootstrap" } });
  initRuntimeMeta(store, "inst_test", config);
  return store;
};
const grant = (store: ReturnType<typeof openStore>, over: Partial<PermitGrantInput> = {}): string =>
  grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "tenant",
    rights: ["*"],
    turn_budget: 1000,
    ...over,
  }).permit_id;

describe("vault leak scan on cell admission", () => {
  test("every encoded form is rejected, permit revoked, nothing persists; normal emit settles", () => {
    const dir = makeDir();
    const store = openStore(dir);
    try {
      const secret = "dummy-secret-value-1234567890";
      writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
      writeVaultSecret(dir, "vault://probe/short", "abc123", { backend: "plaintext" }, createVaultCacheCore());
      const offset = Buffer.from(`x${secret}`)
        .toString("base64")
        .slice(2, Math.floor(((1 + secret.length) * 8) / 6));
      const forms: Readonly<Record<string, string>> = {
        raw: secret,
        hex: Buffer.from(secret).toString("hex"),
        reversed: [...secret].reverse().join(""),
        split: secret.split("").join("-"),
        url: encodeURIComponent(secret),
        base64: Buffer.from(secret).toString("base64"),
        base64_offset: offset,
      };
      let seq = 0;
      for (const [name, value] of Object.entries(forms)) {
        seq += 1;
        const permitId = grant(store);
        const emit = () =>
          admitSignal(
            store,
            {
              target: "starter.ping",
              payload: { id: value },
              schema: idSchema,
              permit_id: permitId,
              signal_id: `sig_${name}`,
              corr_id: `corr_${name}`,
              taint: "clean",
              scope_key: "tenant",
            },
            1_700_000_000_000 + seq,
          );
        let thrown: CapcliDomainError | null = null;
        try {
          emit();
        } catch (err) {
          thrown = err instanceof CapcliDomainError ? err : null;
        }
        expect(thrown?.diagnostic.code ?? "NO_ERROR").toBe("E_SECRET_LEAK");
        expect(thrown?.exitCode ?? 0).toBe(5);
        const revoked = withEngineDb(store, "ro", (db) =>
          db.get<{ revoked_at: number | null }>("SELECT revoked_at FROM permits WHERE id = ?", [permitId]),
        );
        expect(revoked?.revoked_at).not.toBeNull();
      }
      const permitId = grant(store);
      const normal = admitSignal(
        store,
        {
          target: "starter.ping",
          payload: { id: "hello-123" },
          schema: idSchema,
          permit_id: permitId,
          signal_id: "sig_normal",
          corr_id: "corr_normal",
          taint: "clean",
          scope_key: "tenant",
        },
        1_700_000_000_100,
      );
      expect(normal.deduplicated).toBe(false);
      const shortPermit = grant(store);
      const short = admitSignal(
        store,
        {
          target: "starter.ping",
          payload: { id: "abc123" },
          schema: idSchema,
          permit_id: shortPermit,
          signal_id: "sig_short",
          corr_id: "corr_short",
          taint: "clean",
          scope_key: "tenant",
        },
        1_700_000_000_101,
      );
      expect(short.deduplicated).toBe(false);
      const persisted = withEngineDb(store, "ro", (db) => ({
        signals: db.all<{ payload_ref: string }>("SELECT payload_ref FROM signals"),
        journal: db.all<{ input_json: string }>("SELECT input_json FROM journal"),
      }));
      expect(JSON.stringify(persisted).includes(secret)).toBe(false);
      expect(persisted.signals).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});

describe("vault leak scan on cell output", () => {
  test("encoded secret in turn output effects is rejected before commit", () => {
    const secret = "dummy-secret-value-1234567890";
    const output: TurnOutputEnvelope = {
      effects: [{ kind: "Send", target: "starter.ping", payload: { id: Buffer.from(secret).toString("hex") } }],
      logs: [],
    };
    const ctx: ClaimedTurnContext = {
      cellType: "starter",
      cellMode: "partitioned",
      partitionKey: "p1",
      requiredRights: [],
      requireClean: false,
      cellTaint: "clean",
      cellLastTs: 0,
      preStateJson: null,
      stateSchema: null,
      inputSchema: null,
      outboundSchemas: {},
      ioRequestSchemas: {},
      signalTaint: "clean",
      signalScopeKey: "tenant",
      permitScopeKey: "tenant",
      permitRights: ["*"],
      permitRevoked: false,
      permitPausedUntil: null,
      permitBudget: 10,
      permitExpiresAt: null,
      rootRevoked: false,
      rootBudget: 10,
      corrTurnCount: 0,
      turnBudgetCeiling: null,
      maxAttempts: 3,
      wireBytesCeiling: 65_536,
      fence: null,
      liveEpoch: 1,
      preStateStatus: null,
      allowedTransitions: [],
      prefetchDefs: [],
      topicSubscribers: {},
      partitionedByCell: {},
      cellSchemaVers: {},
      vaultRefs: [],
    };
    expect(codeOf(() => validateTurnOutputEffects(ctx, output, [secret], null))).toBe("E_SECRET_LEAK");
  });
});

describe("endpoint bindings reach io egress", () => {
  const spec = (path: string): ResourceSpec => ({
    id: "probe",
    http: {
      base_url_ref: "endpoint://probe_api",
      auth: { type: "bearer", vault_ref: "vault://probe/api_key" },
      rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
    },
    operations: {
      echo: { method: "POST", path, req: idSchema, res: idSchema, delivery: "idempotent" },
    },
    vault_refs: ["vault://probe/api_key"],
  });
  const seedOutbox = (dir: string, endpoints: InstanceConfig["endpoints"]) => {
    const store = openStore(dir, configJson(endpoints));
    writeVaultSecret(dir, "vault://probe/api_key", "upstream-api-key-value", { backend: "plaintext" }, createVaultCacheCore());
    const permitId = grant(store);
    const now = 1_700_000_000_000;
    withEngineDb(store, "immediate", (db) => {
      db.run(
        "INSERT INTO signals (id,target,payload_ref,permit_id,root_id,scope_key,corr_id,idempotency_key,priority,schema_ver,taint,attempts,status,partition_key,deliver_at) VALUES ('sig1','io.probe.echo','{}',?,'root','tenant','corr1','idem1','WORK',1,'clean',0,'queued','',?)",
        [permitId, now],
      );
      db.run(
        "INSERT INTO io_outbox (id,signal_id,permit_id,resource_id,op,scope_key,req_json,reply_to,idempotency_key,deliver_at,attempts,status,created_at) VALUES ('out1','sig1',?,'probe','echo','tenant','{\"id\":\"hello\"}','','idem1',?,0,'pending',?)",
        [permitId, now, now],
      );
    });
    return { store, now };
  };
  const outboxRow = (store: ReturnType<typeof openStore>) =>
    withEngineDb(store, "ro", (db) =>
      db.get<{ status: string; error_code: string | null; http_status: number | null }>(
        "SELECT status,error_code,http_status FROM io_outbox WHERE id='out1'",
      ),
    );

  test("clean echo settles against local upstream; SSRF and redirect targets fail typed", async () => {
    let hits = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        hits += 1;
        const url = new URL(req.url);
        if (url.pathname === "/redir") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/evil" } });
        if (url.pathname === "/meta") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
        const parsed = parseJcs(await req.text());
        const id = isJcsObject(parsed) && typeof parsed["id"] === "string" ? parsed["id"] : "x";
        return Response.json({ id });
      },
    });
    servers.push(upstream);
    const base = `http://127.0.0.1:${upstream.port}`;
    const binding = { probe_api: { base_url: base, egress_hosts: ["127.0.0.1"], allow_http: true } };

    const echo = seedOutbox(makeDir(), binding);
    try {
      await runIoOutboxTick(echo.store, { probe: spec("/echo") }, echo.now);
      expect(outboxRow(echo.store)).toEqual({ status: "done", error_code: null, http_status: 200 });
      expect(hits).toBe(1);
    } finally {
      echo.store.close();
    }

    const ssrf = seedOutbox(makeDir(), {
      probe_api: { base_url: "http://169.254.169.254", egress_hosts: ["169.254.169.254"], allow_http: true },
    });
    try {
      await runIoOutboxTick(ssrf.store, { probe: spec("/echo") }, ssrf.now);
      expect(outboxRow(ssrf.store)?.status).toBe("failed");
      expect(outboxRow(ssrf.store)?.error_code).toBe(DiagCode.E_IO_SSRF);
      expect(hits).toBe(1);
    } finally {
      ssrf.store.close();
    }

    for (const path of ["/redir", "/meta"]) {
      const redir = seedOutbox(makeDir(), binding);
      try {
        await runIoOutboxTick(redir.store, { probe: spec(path) }, redir.now);
        expect(outboxRow(redir.store)?.status).toBe("failed");
        expect(outboxRow(redir.store)?.error_code).toBe(DiagCode.E_IO_SSRF);
      } finally {
        redir.store.close();
      }
    }
    expect(hits).toBe(3);
  });

  test("missing binding parks as typed retry and later ticks keep serving", async () => {
    const seeded = seedOutbox(makeDir(), {});
    try {
      const first = await runIoOutboxTick(seeded.store, { probe: spec("/echo") }, seeded.now);
      expect(first.processed).toBe(1);
      expect(outboxRow(seeded.store)?.status).toBe("pending");
      expect(outboxRow(seeded.store)?.error_code).toBe(DiagCode.E_MISSING_SECRET);
      const second = await runIoOutboxTick(seeded.store, { probe: spec("/echo") }, seeded.now + 400_000);
      expect(second.processed).toBe(1);
      expect(outboxRow(seeded.store)?.status).toBe("pending");
    } finally {
      seeded.store.close();
    }
  });
});

describe("webhook dedup precedence", () => {
  test("webhook-id wins over body id; body id and hash fallback derive stable keys", async () => {
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"a"}', sha256Hex)).toBe(
      deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"b"}', sha256Hex),
    );
    expect(deriveWebhookDedupKeyCore("res", {}, '{"id":"evt_9"}', sha256Hex)).toBe("wh:res:evt:evt_9");
    expect(deriveWebhookDedupKeyCore("res", {}, '{"id":42}', sha256Hex)).toBe("wh:res:evt:42");
    expect(deriveWebhookDedupKeyCore("res", {}, "not json at all", sha256Hex)).toBe(`wh:res:sig:${sha256Hex("not json at all")}`);

    const dir = makeDir();
    const store = openStore(dir);
    try {
      grant(store, { taint: "untrusted", webhook_resource: "res1" });
      const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
      const resource: ResourceSpec = {
        id: "res1",
        http: {
          base_url_ref: "endpoint://res1",
          auth: { type: "bearer", vault_ref: "vault://k" },
          rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
        },
        operations: {},
        webhook: {
          signature_header: "webhook-signature",
          scheme: "rfc_standard",
          vault_ref: "vault://wh",
          tolerance_seconds: 300,
          target: "starter.ping",
          scope_key: "tenant",
        },
        vault_refs: [],
      };
      const now = Date.now();
      const deliver = async (bodyId: string) => {
        const body = JSON.stringify({ id: bodyId });
        const ts = String(Math.floor(now / 1000));
        const sig = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
          .update(`msg_1.${ts}.${body}`)
          .digest("base64");
        return handleWebhookIngress({
          store,
          resource,
          input: {
            headers: {
              "content-type": "application/json",
              "webhook-id": "msg_1",
              "webhook-timestamp": ts,
              "webhook-signature": `v1,${sig}`,
            },
            raw_body: body,
            now_ms: now,
          },
          secrets: [secret],
          targetSchema: idSchema,
          requireClean: false,
        });
      };
      const first = await deliver("a");
      const second = await deliver("b");
      expect(first.http_status).toBe(202);
      expect(second.http_status).toBe(202);
      expect(second.deduplicated).toBe(true);
      expect(second.signal_id).toBe(first.signal_id);
      const rows = withEngineDb(store, "ro", (db) => db.all<{ id: string }>("SELECT id FROM signals"));
      expect(rows).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("vault key validation and migration coverage", () => {
  const keyB64 = (fill: number): string => Buffer.from(new Uint8Array(32).fill(fill)).toString("base64");
  test("wrong-key secret-set is refused and creates no mixed-key file", () => {
    const dir = makeDir();
    withEnv({ CAPCLI_VAULT_KEY: keyB64(1), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(dir, "vault://a", "first-secret-value", { backend: "aes256gcm" }, createVaultCacheCore());
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(
        codeOf(() => writeVaultSecret(dir, "vault://b", "second-secret-value", { backend: "aes256gcm" }, createVaultCacheCore())),
      ).toBe(DiagCode.E_MISSING_SECRET);
      expect(existsSync(join(dir, "private/vault/b"))).toBe(false);
      expect(
        codeOf(() => writeVaultSecret(dir, "vault://a", "overwrite-secret-value", { backend: "aes256gcm" }, createVaultCacheCore())),
      ).toBe(DiagCode.E_MISSING_SECRET);
    });
    withEnv({ CAPCLI_VAULT_KEY: keyB64(2), CAPCLI_VAULT_KEY_PREVIOUS: keyB64(1), CAPCLI_VAULT_BACKEND: undefined }, () => {
      writeVaultSecret(dir, "vault://b", "second-secret-value", { backend: "aes256gcm" }, createVaultCacheCore());
      expect(existsSync(join(dir, "private/vault/b"))).toBe(true);
    });
  });

  test("reload under aes256gcm rejects non-registry plaintext files", () => {
    const dir = makeDir();
    writeVaultSecret(dir, "vault://orphan", "orphan-plaintext-secret", { backend: "plaintext" }, createVaultCacheCore());
    expect(existsSync(join(dir, "private/vault/.legacy-plaintext"))).toBe(false);
    withEnv({ CAPCLI_VAULT_KEY: keyB64(3), CAPCLI_VAULT_KEY_PREVIOUS: undefined, CAPCLI_VAULT_BACKEND: undefined }, () => {
      expect(codeOf(() => reloadVaultCache([], dir, { backend: "aes256gcm" }, createVaultCacheCore()))).toBe(DiagCode.E_SCHEMA_DRIFT);
    });
    expect(readFileSync(join(dir, "private/vault/orphan"), "utf8")).toBe("orphan-plaintext-secret");
  });
});
