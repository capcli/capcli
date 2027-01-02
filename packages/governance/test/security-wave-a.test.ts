import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitSignal } from "@capcli/engine";
import type { EngineExecDeps } from "@capcli/engine";
import { assertVaultScanClean, loadExecutionContext } from "@capcli/engine";
import { authorizeOutbox, claimPendingIoOutboxIds, penalizePermit, readIoOutboxItem } from "@capcli/engine";
import { assertPermitRowActiveCore } from "@capcli/engine";
import { readWebhookPermit, revokePermitRow } from "@capcli/engine";
import { grantPermit } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { inspectPermitRow, withReadonlyViewDb } from "@capcli/engine";
import { initRuntimeMeta } from "@capcli/engine";
import { markIoOutboxResult } from "@capcli/engine";
import { runIoOutboxTick } from "@capcli/io-server";
import { createIoVaultContext, vaultScanText } from "@capcli/io-server";
import { createVaultCacheCore } from "@capcli/io-server";
import { reloadVaultCache, resolveVaultSecrets, writeVaultSecret } from "@capcli/io-server";
import { deriveWebhookDedupKeyCore } from "@capcli/io-server";
import { handleWebhookIngress } from "@capcli/io-server";
import {
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type PermitGrantInput,
  type ResourceSpec,
  type SchemaNode,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import { DEFAULT_SYSTEM_LIMITS } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase, sha256Hex } from "@capcli/runtime";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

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
const idSchema: SchemaNode = { kind: "object", properties: { id: str }, required: ["id"], additional_properties: false, meta: {} };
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
    profile: "embedded",
    servers: [],
  });
const openStore = (dir: string, config: string = configJson()) => {
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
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

const scanOptions = (dir: string, refs: readonly `vault://${string}`[]): EngineExecDeps => {
  const ctx = createIoVaultContext({ state_dir: dir, backend: "plaintext", vaultRefs: () => refs });
  return {
    mode: "governance_snapshot",
    mirror: null,
    vault_scan: async (text: string) => vaultScanText(ctx, text),
    sql_view_query: null,
    require_vault_scan: true,
  };
};

describe("vault leak scan on cell admission", () => {
  test("every encoded form is rejected, permit revoked, nothing persists; normal emit settles", async () => {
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
      const options = scanOptions(dir, ["vault://probe/key", "vault://probe/short"]);
      let seq = 0;
      for (const [name, value] of Object.entries(forms)) {
        seq += 1;
        const permitId = grant(store);
        const emit = async () =>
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
            options,
          );
        let thrown: CapcliDomainError | null = null;
        try {
          await emit();
        } catch (err) {
          thrown = err instanceof CapcliDomainError ? err : null;
        }
        expect(thrown?.diagnostic.code ?? "NO_ERROR").toBe("E_SECRET_LEAK");
        expect(thrown?.exit_code ?? 0).toBe(5);
        expect(inspectPermitRow(store, permitId)?.revoked_at).not.toBeNull();
      }
      const permitId = grant(store);
      const normal = await admitSignal(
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
        options,
      );
      expect(normal.deduplicated).toBe(false);
      const shortPermit = grant(store);
      const short = await admitSignal(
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
        options,
      );
      expect(short.deduplicated).toBe(false);
      const persisted = withReadonlyViewDb(store, (db) => ({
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
  test("encoded secret in turn output is rejected by the injected scan before commit", async () => {
    const dir = makeDir();
    const store = openStore(dir);
    try {
      const secret = "dummy-secret-value-1234567890";
      writeVaultSecret(dir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
      const options = scanOptions(dir, ["vault://probe/key"]);
      const exec = loadExecutionContext(store, options);
      const outputJson = JSON.stringify({
        effects: [{ kind: "Send", target: "starter.ping", payload: { id: Buffer.from(secret).toString("hex") } }],
        logs: [],
      });
      let thrown: CapcliDomainError | null = null;
      try {
        await assertVaultScanClean(exec, outputJson);
      } catch (err) {
        thrown = err instanceof CapcliDomainError ? err : null;
      }
      expect(thrown?.diagnostic.code ?? "NO_ERROR").toBe("E_SECRET_LEAK");
      await assertVaultScanClean(exec, JSON.stringify({ id: "hello-123" }));
    } finally {
      store.close();
    }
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
    inImmediateTxn(store, (db) => {
      db.run(
        "INSERT INTO signals (id,target,payload_ref,permit_id,root_id,scope_key,corr_id,idempotency_key,priority,schema_ver,taint,attempts,status,partition_key,deliver_at) VALUES ('sig1','io.probe.echo','{}',?,'root','tenant','corr1','idem1','WORK',1,'clean',0,'queued','',?)",
        [permitId, now],
      );
      db.run(
        "INSERT INTO io_outbox (id,signal_id,permit_id,resource_id,op,scope_key,req_json,reply_to,idempotency_key,deliver_at,attempts,status,created_at) VALUES ('out1','sig1',?,'probe','echo','tenant','{\"id\":\"hello\"}','','idem1',?,0,'pending',?)",
        [permitId, now, now],
      );
    });
    return { store, now, dir, permitId };
  };
  const outboxRow = (store: ReturnType<typeof openStore>) =>
    withReadonlyViewDb(store, (db) =>
      db.get<{ status: string; error_code: string | null; http_status: number | null }>(
        "SELECT status,error_code,http_status FROM io_outbox WHERE id='out1'",
      ),
    );

  const tick = async (
    seeded: { store: ReturnType<typeof openStore>; dir: string },
    resource: ResourceSpec,
    endpoints: InstanceConfig["endpoints"],
    nowMs: number,
  ): Promise<{ readonly processed: number }> => {
    const cache = createVaultCacheCore();
    return runIoOutboxTick({
      host: {
        settle: (outboxId, result, settleNow, generation) => {
          markIoOutboxResult(seeded.store, outboxId, result, settleNow, generation);
        },
        revokePermit: (permitId, revokeNow) => {
          revokePermitRow(seeded.store, permitId, revokeNow);
        },
        vaultSecrets: (refs) => resolveVaultSecrets(refs, seeded.dir, { backend: "plaintext" }, cache),
        leakFormsCache: new Map(),
        authorizeOutbox: async (outboxId) => {
          const auth = authorizeOutbox(seeded.store, outboxId, nowMs);
          return auth.authorized ? { authorized: true } : { authorized: false, error_code: auth.error_code };
        },
        limits: () => DEFAULT_SYSTEM_LIMITS,
        env: () => "sim",
      },
      claim: async (limit, claimNow) =>
        claimPendingIoOutboxIds(seeded.store, claimNow, limit).map((id) => readIoOutboxItem(seeded.store, id, claimNow)),
      resources: { probe: resource },
      endpoints,
      simMode: "sandbox",
      maxWorkers: 2,
      nowMs,
    });
  };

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
      await tick(echo, spec("/echo"), binding, echo.now);
      expect(outboxRow(echo.store)).toEqual({ status: "done", error_code: null, http_status: 200 });
      expect(hits).toBe(1);
    } finally {
      echo.store.close();
    }

    const ssrf = seedOutbox(makeDir(), {
      probe_api: { base_url: "http://169.254.169.254", egress_hosts: ["169.254.169.254"], allow_http: true },
    });
    try {
      await tick(
        ssrf,
        spec("/echo"),
        { probe_api: { base_url: "http://169.254.169.254", egress_hosts: ["169.254.169.254"], allow_http: true } },
        ssrf.now,
      );
      expect(outboxRow(ssrf.store)?.status).toBe("failed");
      expect(outboxRow(ssrf.store)?.error_code).toBe(DiagCode.E_IO_SSRF);
      expect(hits).toBe(1);
    } finally {
      ssrf.store.close();
    }

    for (const path of ["/redir", "/meta"]) {
      const redir = seedOutbox(makeDir(), binding);
      try {
        await tick(redir, spec(path), binding, redir.now);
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
      const first = await tick(seeded, spec("/echo"), {}, seeded.now);
      expect(first.processed).toBe(1);
      expect(outboxRow(seeded.store)?.status).toBe("pending");
      expect(outboxRow(seeded.store)?.error_code).toBe(DiagCode.E_MISSING_SECRET);
      const second = await tick(seeded, spec("/echo"), {}, seeded.now + 400_000);
      expect(second.processed).toBe(1);
      expect(outboxRow(seeded.store)?.status).toBe("pending");
    } finally {
      seeded.store.close();
    }
  });

  test("paused permit settles retryable E_THRASH_COOLDOWN and revoked permit settles failed, zero egress", async () => {
    let hits = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits += 1;
        return Response.json({ id: "x" });
      },
    });
    servers.push(upstream);
    const binding = { probe_api: { base_url: `http://127.0.0.1:${upstream.port}`, egress_hosts: ["127.0.0.1"], allow_http: true } };

    const paused = seedOutbox(makeDir(), binding);
    try {
      penalizePermit(paused.store, paused.permitId, 1, paused.now + 60_000);
      await tick(paused, spec("/echo"), binding, paused.now);
      expect(outboxRow(paused.store)?.status).toBe("pending");
      expect(outboxRow(paused.store)?.error_code).toBe(DiagCode.E_THRASH_COOLDOWN);
    } finally {
      paused.store.close();
    }

    const revoked = seedOutbox(makeDir(), binding);
    try {
      revokePermitRow(revoked.store, revoked.permitId, revoked.now);
      await tick(revoked, spec("/echo"), binding, revoked.now);
      expect(outboxRow(revoked.store)?.status).toBe("failed");
      expect(outboxRow(revoked.store)?.error_code).toBe(DiagCode.E_PERMIT_REVOKED);
    } finally {
      revoked.store.close();
    }
    expect(hits).toBe(0);
  });
});

describe("webhook dedup precedence", () => {
  test("signed webhook-id wins only under rfc_standard; unsigned header ignored, body id and hash fallback derive stable keys", async () => {
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"a"}', sha256Hex, "rfc_standard")).toBe(
      deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"b"}', sha256Hex, "rfc_standard"),
    );
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"a"}', sha256Hex, "rfc_standard")).toBe("wh:res:evt:msg_1");
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"a"}', sha256Hex)).toBe("wh:res:evt:a");
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"a"}', sha256Hex, "hmac_sha256")).toBe("wh:res:evt:a");
    expect(deriveWebhookDedupKeyCore("res", { "webhook-id": "msg_1" }, '{"id":"b"}', sha256Hex, "stripe_v1")).toBe("wh:res:evt:b");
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
          host: {
            resolveWebhookPermit: async (resourceId, permitNow) =>
              assertPermitRowActiveCore(readWebhookPermit(store, resourceId), "webhook permit", permitNow).id,
            admit: async (input, admitNow) =>
              admitSignal(store, input, admitNow, {
                mode: "governance_snapshot",
                mirror: null,
                vault_scan: null,
                sql_view_query: null,
                require_vault_scan: false,
              }),
            vaultSecrets: () => ({}),
            maxWebhookBytes: () => DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
          },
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
          target_schema: idSchema,
          require_clean: false,
        });
      };
      const first = await deliver("a");
      const second = await deliver("b");
      expect(first.http_status).toBe(202);
      expect(second.http_status).toBe(202);
      expect(second.deduplicated).toBe(true);
      expect(second.signal_id).toBe(first.signal_id);
      const rows = withReadonlyViewDb(store, (db) => db.all<{ id: string }>("SELECT id FROM signals"));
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

  test("env secret colliding with vault_file fails closed on resolve and on write", () => {
    const dir = makeDir();
    writeVaultSecret(dir, "vault://probe/api_key", "file-secret-value", { backend: "plaintext" }, createVaultCacheCore());
    const envKey = `CAPCLI_SECRET_V2_${Buffer.from("probe/api_key", "utf8").toString("hex").toUpperCase()}`;
    withEnv({ [envKey]: "env-secret-value" }, () => {
      expect(codeOf(() => resolveVaultSecrets(["vault://probe/api_key"], dir, { backend: "plaintext" }, createVaultCacheCore()))).toBe(
        DiagCode.E_CONTRACT_VIOLATION,
      );
      expect(
        codeOf(() => writeVaultSecret(dir, "vault://probe/api_key", "overwrite-value", { backend: "plaintext" }, createVaultCacheCore())),
      ).toBe(DiagCode.E_CONTRACT_VIOLATION);
    });
    expect(resolveVaultSecrets(["vault://probe/api_key"], dir, { backend: "plaintext" }, createVaultCacheCore())).toEqual({
      "vault://probe/api_key": "file-secret-value",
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
