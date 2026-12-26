import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode, type JcsValue, isJcsObject, parseJcs, parseSystemManifest } from "@capcli/protocol";
import { fetchWithHardenedRedirects } from "../src/http-egress.wire.js";
import { parseRuntimeInstanceConfigCore } from "../src/instance-config.core.js";
import { assertMirrorHeadBaseKeyCore, buildMirrorBaseKeyCore, decodeMirrorHeadExtCore, encodeMirrorHeadCore } from "../src/mirror.core.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { initRuntimeMeta } from "../src/store.wire.js";
import { classifyWaitOutcomeCore } from "../src/wait-outcome.core.js";

const roots: string[] = [];
const isWin32 = process.platform === "win32";
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-wave2b-${label}-`));
  roots.push(dir);
  return dir;
};
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(async () => {
  for (const server of servers) await server.stop(true);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const codeOf = (fn: () => JcsValue | object | undefined): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};
const CONFIG = {
  env: "sim",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
};

describe("wait leased stranded", () => {
  test("timeout distinguishes leased with retry-after and lease expiry", () => {
    const outcome = classifyWaitOutcomeCore(
      [
        {
          id: "s1",
          target: "cell.go",
          status: "leased",
          attempts: 1,
          deliver_at: 1_000,
          leased_until: 31_000,
          error_code: null,
          effects_json: null,
          logs_json: null,
        },
      ],
      [],
      5_000,
      5_000,
    );
    expect(outcome?.status).toBe("timeout");
    expect(outcome?.reason).toBe("leased_stranded");
    expect(outcome?.lease_expires_at).toBe(31_000);
    expect(outcome?.retry_after_ms).toBe(26_000);
  });
  test("queued due timeout reports queued_no_dispatcher", () => {
    const outcome = classifyWaitOutcomeCore(
      [
        {
          id: "s1",
          target: "cell.go",
          status: "queued",
          attempts: 0,
          deliver_at: 1_000,
          error_code: null,
          effects_json: null,
          logs_json: null,
        },
      ],
      [],
      5_000,
      5_000,
    );
    expect(outcome?.reason).toBe("queued_no_dispatcher");
  });
});

describe("instance config strict validation", () => {
  test("unknown key, bad env, bad max_workers rejected typed", () => {
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify({ ...CONFIG, bogus: 1 }), "instance.json"))).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify({ ...CONFIG, env: "staging" }), "instance.json"))).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify({ ...CONFIG, max_workers: -1 }), "instance.json"))).toBe(
      DiagCode.E_CONTRACT_VIOLATION,
    );
    expect(codeOf(() => parseRuntimeInstanceConfigCore("{nope", "instance.json"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
  test("endpoint egress host must cover base_url host", () => {
    const bad = { ...CONFIG, endpoints: { stripe: { base_url: "https://api.stripe.com", egress_hosts: ["example.com"] } } };
    expect(codeOf(() => parseRuntimeInstanceConfigCore(JSON.stringify(bad), "instance.json"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    const good = { ...CONFIG, endpoints: { stripe: { base_url: "https://api.stripe.com", egress_hosts: ["stripe.com"] } } };
    expect(parseRuntimeInstanceConfigCore(JSON.stringify(good), "instance.json").endpoints["stripe"]?.base_url).toBe(
      "https://api.stripe.com",
    );
  });
  test("manifest version and unknown keys rejected typed", () => {
    const limits = {
      timeout_ms: 10000,
      lease_ttl_ms: 30000,
      max_attempts: 3,
      max_prefetch_bytes: 1048576,
      max_call_egress_bytes: 5242880,
      max_indexes: 8,
      max_webhook_payload_bytes: 1048576,
      dedup_ttl_ms: 604800000,
      max_pending_applies: 3,
      max_journal_hot_days: 30,
    };
    const blobs = { max_upload_bytes: 10485760, allowed_mime: ["application/pdf"], strict_blob_isolation: true };
    const manifest = (over: Record<string, JcsValue>): string => JSON.stringify({ capcli_version: "1.0.0", limits, blobs, ...over });
    expect(codeOf(() => parseSystemManifest(manifest({})))).toBe("NO_ERROR");
    expect(codeOf(() => parseSystemManifest(manifest({ capcli_version: "9.9.9" })))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(codeOf(() => parseSystemManifest(manifest({ bogus: 1 })))).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});

describe("store open integrity", () => {
  test("eager must-exist open creates no files and throws typed uninitialized at open", () => {
    const dir = makeDir("lazy");
    const dbPath = join(dir, "private", "capcli.db");
    expect(codeOf(() => openEngineStore({ dbPath, mustExist: true, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_NEEDS_INPUT);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(dir, "private"))).toBe(false);
  });
  test("corrupt main store header is typed E_SCHEMA_DRIFT and file preserved", () => {
    const dir = makeDir("corrupt");
    const dbPath = join(dir, "capcli.db");
    writeFileSync(dbPath, "garbage-not-sqlite-at-all........");
    expect(codeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(existsSync(dbPath)).toBe(true);
  });
  test("orphan WAL is quarantined and typed, no fresh db created over it", () => {
    const dir = makeDir("orphan");
    const dbPath = join(dir, "capcli.db");
    writeFileSync(`${dbPath}-wal`, "wal-bytes");
    expect(codeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(readdirSync(dir).some((n) => n.includes(".corrupt-") && n.endsWith("-wal"))).toBe(true);
  });
  test("v1 db already containing v2 column fails typed before backup accumulation", () => {
    const dir = makeDir("migshape");
    const dbPath = join(dir, "private", "capcli.db");
    const seed = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(seed, "inst", JSON.stringify(CONFIG));
    seed.close();
    const raw = new Database(dbPath);
    raw.exec("PRAGMA user_version = 1;");
    raw.close();
    expect(codeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(codeOf(() => openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const priv = join(dir, "private");
    expect(readdirSync(priv).filter((n) => n.startsWith("pre-migration"))).toEqual([]);
  });
  test("migration backup is deterministic under private and private to the owner", () => {
    const dir = makeDir("migbackup");
    const dbPath = join(dir, "private", "capcli.db");
    const seed = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    initRuntimeMeta(seed, "inst", JSON.stringify(CONFIG));
    seed.close();
    const raw = new Database(dbPath);
    raw.exec("DROP INDEX IF EXISTS idx_signals_partition; ALTER TABLE signals DROP COLUMN partition_key; PRAGMA user_version = 1;");
    raw.close();
    const migrated = openEngineStore({ dbPath: dbPath, policy: { kind: "bootstrap" } });
    migrated.close();
    const backup = join(dir, "private", "pre-migration-v1-to-v2.db");
    expect(existsSync(backup)).toBe(true);
    if (!isWin32) expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(readFileSync(backup).subarray(0, 15).toString("utf8")).toBe("SQLite format 3");
  });
});

describe("mirror head validation", () => {
  const head = {
    epoch: 2,
    holder_id: "h1",
    gen: 3,
    wal_bytes: 0,
    base_key: buildMirrorBaseKeyCore("s3://bucket/prefix", 3),
    heartbeat_ts: 1,
  };
  test("base_key mismatch rejected typed", () => {
    expect(codeOf(() => assertMirrorHeadBaseKeyCore(head, "s3://bucket/prefix") ?? "ok")).toBe("NO_ERROR");
    expect(
      codeOf(
        () => assertMirrorHeadBaseKeyCore({ ...head, base_key: "s3://evil/base/0000000003.sqlite.zst" }, "s3://bucket/prefix") ?? "ok",
      ),
    ).toBe(DiagCode.E_MIRROR_IO);
    expect(codeOf(() => assertMirrorHeadBaseKeyCore({ ...head, epoch: 0 }, "s3://bucket/prefix") ?? "ok")).toBe(DiagCode.E_MIRROR_IO);
  });
  test("unknown head keys rejected typed", () => {
    const bytes = encodeMirrorHeadCore(head);
    const parsed = parseJcs(new TextDecoder().decode(bytes));
    if (!isJcsObject(parsed)) throw new Error("head not object");
    const obj: Record<string, JcsValue> = { ...parsed, bogus: 1 };
    expect(codeOf(() => decodeMirrorHeadExtCore(new TextEncoder().encode(JSON.stringify(obj))))).toBe(DiagCode.E_MIRROR_IO);
  });
});

describe("egress redirects", () => {
  test("301 POST becomes GET and drops body same-origin", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname} body=${await req.text()}`);
        if (url.pathname === "/start") return new Response(null, { status: 301, headers: { location: "/end" } });
        return new Response("done");
      },
    });
    servers.push(server);
    const res = await fetchWithHardenedRedirects(
      {
        url: `http://127.0.0.1:${server.port}/start`,
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "secret-body",
        httpsOnly: false,
        maxBytes: 4096,
        timeoutMs: 5_000,
      },
      { allowLoopback: true },
    );
    expect(res.body).toBe("done");
    expect(seen).toEqual(["POST /start body=secret-body", "GET /end body="]);
  });
  test("redirect loop hits limit typed", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: "/loop" } }),
    });
    servers.push(server);
    let code = "NO_ERROR";
    try {
      await fetchWithHardenedRedirects(
        { url: `http://127.0.0.1:${server.port}/loop`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
        { allowLoopback: true },
      );
    } catch (err) {
      code = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });
});
