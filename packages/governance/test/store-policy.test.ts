import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTurnCommitCore } from "@capcli/engine";
import { buildClaimedTurnContextCore } from "@capcli/engine";
import { resolveWorkerSandboxMode } from "@capcli/engine";
import { readInstanceConfig, syncInstanceConfigFromFile } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { beginInFlightTurn, endInFlightTurn } from "@capcli/engine";
import type { EngineStore, SignalRow } from "@capcli/engine";
import { initRuntimeMeta } from "@capcli/engine";
import { waitCorrSettled, waitForInFlightTurnsDrained } from "@capcli/engine";
import { spawnPreparedWorker } from "@capcli/engine";
import { ensureVaultKeyFile } from "@capcli/io-server";
import {
  CapcliDomainError,
  DiagCode,
  UnimplementedError,
  canonicalizeJcs,
  createCapcliError,
  deriveIoIdempotencyKey,
  deriveTurnUuid,
} from "@capcli/protocol";
import { type SqliteSession, hmacSha256Hex, openSqliteDatabase, sha256Hex } from "@capcli/runtime";
import { verifySystemArchive } from "../src/verify.wire.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const roots: string[] = [];
const isWin32 = process.platform === "win32";
const makeDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-policy-${label}-`));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const configJson = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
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
    ...overrides,
  });

const seedStore = (label: string, config = configJson()): { dir: string; dbPath: string; store: EngineStore } => {
  const dir = makeDir(label);
  const dbPath = join(dir, "private", "capcli.db");
  const store = openEngineStore(dbPath, { kind: "bootstrap" });
  initRuntimeMeta(store, `inst_${label}`, config);
  return { dir, dbPath, store };
};

const errorOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected throw");
};

const domainErrorOf = (fn: () => unknown): CapcliDomainError => {
  const err = errorOf(fn);
  if (err instanceof CapcliDomainError) return err;
  throw err;
};

describe("HMAC idempotency vectors", () => {
  test("runtime hmacSha256Hex matches the published HMAC-SHA256 known answer", () => {
    expect(hmacSha256Hex("key", "The quick brown fox jumps over the lazy dog")).toBe(
      "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8",
    );
  });

  test("deriveIoIdempotencyKey is HMAC(permit, canonical [io, uuid]), not a plain hash", () => {
    const permitId = "perm_1";
    const uuid = "123e4567-e89b-52d3-a456-426614174000";
    const expected = createHmac("sha256", permitId)
      .update(canonicalizeJcs(["io", uuid]))
      .digest("hex");
    const key = deriveIoIdempotencyKey(permitId, uuid, hmacSha256Hex);
    expect(key).toBe(expected);
    expect(key).not.toBe(sha256Hex(uuid));
    expect(key).not.toBe(uuid);
    expect(deriveIoIdempotencyKey("perm_2", uuid, hmacSha256Hex)).not.toBe(key);
  });

  test("deriveTurnUuid is HMAC-keyed by permit and differs from the sha256 silent-break", () => {
    const uuid = deriveTurnUuid("perm_1", "sig_1", 0, hmacSha256Hex);
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const expectedHex = createHmac("sha256", "perm_1")
      .update(canonicalizeJcs(["turn", "sig_1", 0]))
      .digest("hex");
    expect(uuid.replaceAll("-", "").slice(0, 12)).toBe(expectedHex.slice(0, 12));
    expect(deriveTurnUuid("perm_2", "sig_1", 0, hmacSha256Hex)).not.toBe(uuid);
  });

  test("planned io_outbox row carries the HMAC idempotency key, not the row id", () => {
    const signal: SignalRow = {
      id: "sig_io",
      target: "order.create",
      target_cell: "order",
      payload_ref: "{}",
      permit_id: "perm_1",
      root_id: "perm_root",
      scope_key: "s1",
      corr_id: "corr_1",
      causation_id: null,
      cancel_key: null,
      deliver_at: 1_000,
      idempotency_key: "idem_sig",
      priority: "WORK",
      schema_ver: 1,
      precondition_json: null,
      taint: "clean",
      status: "leased",
      leased_until: null,
      attempts: 1,
      audit_meta_json: null,
      partition_key: "",
    };
    const ctx = buildClaimedTurnContextCore(
      signal,
      null,
      { cell: null, permit: null, root_permit: null, corr_turn_count: 0, registry_json: null },
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
    );
    const plan = planTurnCommitCore({
      signal,
      ctx,
      output: {
        effects: [{ kind: "Io", resource_id: "r1", op: "charge", request: { amount: 1 }, reply_to: "order.paid" }],
        logs: [],
      },
      redacted_input_json: "{}",
      redactedPrefetchedJson: null,
      redactedPreStateJson: null,
      redactedLogs: [],
      nowMs: 1_000,
      durationMs: 1,
      hmac: hmacSha256Hex,
    });
    const item = plan.io_outbox_items[0];
    if (item === undefined) throw new Error("io item missing");
    expect(item.idempotency_key).toBe(deriveIoIdempotencyKey("perm_1", item.id, hmacSha256Hex));
    expect(item.idempotency_key).not.toBe(item.id);
    expect(item.idempotency_key).not.toBe(sha256Hex(item.id));
  });
});

describe("openEngineStore policy enforcement", () => {
  test("bootstrap opens fresh unseeded; existing then opens seeded", () => {
    const { dbPath, store } = seedStore("fresh");
    store.close();
    const reopened = openEngineStore(dbPath, { kind: "existing", requested_env: "sim" });
    expect(readInstanceConfig(reopened).env).toBe("sim");
    reopened.close();
  });

  test("existing with env mismatch throws E_ENV_MISMATCH at open and returns no handle", () => {
    const { dbPath, store } = seedStore("env");
    store.close();
    const err = domainErrorOf(() => openEngineStore(dbPath, { kind: "existing", requested_env: "prod" }));
    expect(err.diagnostic.code).toBe(DiagCode.E_ENV_MISMATCH);
  });

  test("existing rejects drifted instance.json at open; explicit reload applies it", () => {
    const { dir, dbPath, store } = seedStore("sync");
    store.close();
    writeFileSync(join(dir, "private", "instance.json"), configJson({ max_workers: 7 }));
    const err = domainErrorOf(() => openEngineStore(dbPath, { kind: "existing" }));
    expect(err.diagnostic.code).toBe(DiagCode.E_ENV_MISMATCH);
    const check = openEngineStore(dbPath, { kind: "bootstrap" });
    expect(readInstanceConfig(check).max_workers).toBe(2);
    expect(syncInstanceConfigFromFile(check, dir).max_workers).toBe(7);
    expect(readInstanceConfig(check).max_workers).toBe(7);
    check.close();
    const reopened = openEngineStore(dbPath, { kind: "existing" });
    expect(readInstanceConfig(reopened).max_workers).toBe(7);
    reopened.close();
  });

  test("verify rejects drifted instance.json and never syncs it into SQLite", async () => {
    const { dir, store } = seedStore("verifydrift");
    try {
      writeFileSync(join(dir, "private", "instance.json"), configJson({ max_workers: 7 }));
      const err = await verifySystemArchive(store, { entries: [] }, {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CapcliDomainError);
      if (err instanceof CapcliDomainError) expect(err.diagnostic.code).toBe(DiagCode.E_ENV_MISMATCH);
      expect(readInstanceConfig(store).max_workers).toBe(2);
    } finally {
      store.close();
    }
  });

  test("existing with invalid workspace manifest throws at open", () => {
    const { dir, dbPath, store } = seedStore("manifest");
    store.close();
    writeFileSync(join(dir, "system.manifest"), "not a manifest\n");
    expect(() => openEngineStore(dbPath, { kind: "existing", workspace_dir: dir })).toThrow();
  });

  test("existing on missing db throws E_NEEDS_INPUT with init remedy", () => {
    const dir = makeDir("missing");
    const err = domainErrorOf(() => openEngineStore(join(dir, "private", "capcli.db"), { kind: "existing" }));
    expect(err.diagnostic.code).toBe(DiagCode.E_NEEDS_INPUT);
    expect(err.diagnostic.remedy).toContain("capcli init");
  });

  test("sharded stored config fails loudly with UnimplementedError at open (existing and bootstrap)", () => {
    const { dbPath, store } = seedStore("sharded", configJson({ topology_mode: "sharded" }));
    store.close();
    for (const policy of [{ kind: "existing" }, { kind: "bootstrap" }] as const) {
      const err = errorOf(() => openEngineStore(dbPath, policy));
      expect(err).toBeInstanceOf(UnimplementedError);
      expect(err.message).toContain("sharded");
    }
  });

  test("sharded instance.json drift is rejected before any sync writes it", () => {
    const { dir, dbPath, store } = seedStore("shardedfile");
    store.close();
    writeFileSync(join(dir, "private", "instance.json"), configJson({ topology_mode: "sharded" }));
    const err = domainErrorOf(() => openEngineStore(dbPath, { kind: "existing" }));
    expect(err.diagnostic.code).toBe(DiagCode.E_ENV_MISMATCH);
    const check = openEngineStore(dbPath, { kind: "bootstrap" });
    expect(readInstanceConfig(check).topology_mode).toBe("standalone");
    check.close();
  });
});

describe("sandbox unavailable code (unit level)", () => {
  test("required-sandbox prepare failure propagates E_SANDBOX_UNAVAILABLE unchanged", async () => {
    const unavailable = createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: "worker sandbox required but unavailable (bwrap missing)",
      culprit: "engine",
    });
    const err = await spawnPreparedWorker(
      {
        workerFile: "/tmp/cell.js",
        mode: "turn",
        encoded: "{}",
        timeoutMs: 1_000,
        maxEgressBytes: 1_024,
        opts: { sandbox: "required", env: "prod" },
      },
      () => {
        throw unavailable;
      },
    ).catch((e: unknown) => e);
    expect(err).toBe(unavailable);
    expect(unavailable.diagnostic.code).toBe(DiagCode.E_SANDBOX_UNAVAILABLE);
  });

  test("resolveWorkerSandboxMode: prod defaults required, explicit required wins", () => {
    expect(resolveWorkerSandboxMode(undefined, "prod")).toBe("required");
    expect(resolveWorkerSandboxMode("required", "dev")).toBe("required");
    expect(resolveWorkerSandboxMode("cooperative", "prod")).toBe("cooperative");
  });
});

describe("commit-listener waiters", () => {
  test("waitCorrSettled wakes on commit notification, not the 1s safety slice", async () => {
    const { store } = seedStore("wait");
    inImmediateTxn(store, (db) =>
      db.run(
        "INSERT INTO signals (id,target,payload_ref,permit_id,root_id,scope_key,corr_id,idempotency_key,priority,schema_ver,taint,attempts,status,partition_key,deliver_at) VALUES ('sig_w','order.go','{}','p','root','s1','corr_w','idem_w','WORK',1,'clean',0,'queued','',1000)",
      ),
    );
    const started = Date.now();
    const waiting = waitCorrSettled(store, "corr_w", "s1", 5_000);
    setTimeout(() => {
      inImmediateTxn(store, (db) => db.run("UPDATE signals SET status = 'committed' WHERE id = 'sig_w'"));
    }, 50);
    const outcome = await waiting;
    expect(outcome.status).toBe("settled");
    expect(Date.now() - started).toBeLessThan(900);
    store.close();
  });

  test("waitForInFlightTurnsDrained resolves when the last in-flight turn ends", async () => {
    const { store } = seedStore("drain");
    beginInFlightTurn(store);
    const waiting = waitForInFlightTurnsDrained(store, 5_000);
    setTimeout(() => endInFlightTurn(store), 30);
    expect(await waiting).toBe(true);
    expect(await waitForInFlightTurnsDrained(store, 10)).toBe(true);
    store.close();
  });
});

describe("vault key file creation", () => {
  test("ensureVaultKeyFile creates a private key and preserves it on second call", () => {
    const dir = makeDir("vaultkey");
    mkdirSync(join(dir, "private"), { recursive: true });
    const keyPath = ensureVaultKeyFile(dir);
    if (!isWin32) expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(Buffer.from(readFileSync(keyPath, "utf8").trim(), "base64")).toHaveLength(32);
    const first = readFileSync(keyPath, "utf8");
    expect(ensureVaultKeyFile(dir)).toBe(keyPath);
    expect(readFileSync(keyPath, "utf8")).toBe(first);
  });
});
