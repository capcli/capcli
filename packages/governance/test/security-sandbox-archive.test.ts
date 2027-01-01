import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compressBundleCells, unpackBundleZst } from "@capcli/engine";
import { parseBundleSigFileCore } from "@capcli/engine";
import { assertBundleManifestMatchesCore, buildBundleManifestFromFilesCore } from "@capcli/engine";
import { resolveWorkerSandboxMode } from "@capcli/engine";
import { insertSignalInTxn } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { type HydratedBundleVerifier, hydrateBundleArtifacts } from "@capcli/engine";
import { inImmediateTxn, initRuntimeMeta, withReadonlyViewDb } from "@capcli/engine";
import { runColdCellWorker } from "@capcli/engine";
import { buildSecretLeakFormsCore, findVaultLeak } from "@capcli/io-server";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type TurnInputEnvelope,
  canonicalizeJcs,
} from "@capcli/protocol";
import { sha256Bytes } from "@capcli/runtime";
import { generateEd25519KeyPairSync, signEd25519Sync, verifyEd25519Sync } from "@capcli/runtime";
import { probeWorkerSandbox } from "@capcli/runtime";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-sandbox-"));
  roots.push(dir);
  return dir;
};

const turnInput = (): TurnInputEnvelope => ({
  state: null,
  message: "go",
  payload: {},
  prefetched_views: {},
  ctx: {
    ts: 1_000,
    scope_key: "s1",
    taint: "clean",
    corr_id: "corr_1",
    epoch: 1,
    partition_key: "p1",
    permit_id: "perm_1",
    signal_id: "sig_1",
  },
});

const writeCell = (dir: string, body: string): string => {
  const file = join(dir, "cell.js");
  writeFileSync(file, body);
  return file;
};

const errorInfo = async <T>(promise: Promise<T>): Promise<{ readonly code: string; readonly message: string }> => {
  try {
    await promise;
    return { code: "NO_ERROR", message: "" };
  } catch (err) {
    return {
      code: err instanceof CapcliDomainError ? err.diagnostic.code : "RAW",
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

const syncErrorCode = <T>(fn: () => T): string => {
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

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("worker sandbox modes", () => {
  test("defaults and env tightening never downgrade prod or configured required", () => {
    withEnv({ CAPCLI_WORKER_SANDBOX: undefined, CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxMode(undefined, "prod")).toBe("required");
      expect(resolveWorkerSandboxMode(undefined, "dev")).toBe("cooperative");
      expect(resolveWorkerSandboxMode(undefined, "sim")).toBe("cooperative");
      expect(resolveWorkerSandboxMode("cooperative", "prod")).toBe("cooperative");
    });
    withEnv({ CAPCLI_WORKER_SANDBOX: "cooperative", CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxMode(undefined, "prod")).toBe("required");
      expect(resolveWorkerSandboxMode("required", "dev")).toBe("required");
    });
    withEnv({ CAPCLI_WORKER_SANDBOX: "required", CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxMode(undefined, "dev")).toBe("required");
      expect(resolveWorkerSandboxMode("cooperative", "dev")).toBe("required");
    });
  });

  test("cooperative worker runs with scrubbed env and fresh cwd, escape residual documented by fixture", async () => {
    const dir = makeDir();
    const sentinel = join(dir, "sentinel.txt");
    writeFileSync(sentinel, "sentinel-value", { mode: 0o600 });
    const cell = writeCell(
      dir,
      [
        'import { readFileSync } from "node:fs";',
        "let read = false;",
        `try { read = readFileSync(${JSON.stringify(sentinel)}, "utf8") === "sentinel-value"; } catch { read = false; }`,
        'console.log(JSON.stringify({ effects: [], logs: [`read=${read}`, `env=${process.env.CAPCLI_TEST_SECRET ?? "absent"}`, `cwd=${process.cwd()}`] }));',
      ].join("\n"),
    );
    process.env["CAPCLI_TEST_SECRET"] = "must-not-leak";
    try {
      const out = await runColdCellWorker({
        workerFile: cell,
        input: turnInput(),
        timeoutMs: 5_000,
        maxEgressBytes: 1_048_576,
        opts: { sandbox: "cooperative", env: "dev" },
      });
      expect(out.logs[0]).toBe("read=true");
      expect(out.logs[1]).toBe("env=absent");
      expect(out.logs[2]).not.toBe(`cwd=${process.cwd()}`);
    } finally {
      process.env["CAPCLI_TEST_SECRET"] = undefined;
    }
  });

  test("required mode either proves denial via canary or refuses dispatch", async () => {
    const dir = makeDir();
    const sentinel = join(dir, "sentinel.txt");
    writeFileSync(sentinel, "sentinel-value", { mode: 0o600 });
    const cell = writeCell(
      dir,
      [
        'import { readFileSync } from "node:fs";',
        'import { createConnection } from "node:net";',
        "let read = false;",
        `try { read = readFileSync(${JSON.stringify(sentinel)}, "utf8").length > 0; } catch { read = false; }`,
        "const net = await new Promise((resolve) => {",
        '  const socket = createConnection({ host: "127.0.0.1", port: 9 });',
        "  const done = (value) => { socket.destroy(); resolve(value); };",
        '  socket.on("connect", () => done(true));',
        '  socket.on("error", () => done(false));',
        "  setTimeout(() => done(false), 750);",
        "});",
        "console.log(JSON.stringify({ effects: [], logs: [`read=${read}`, `net=${net}`] }));",
      ].join("\n"),
    );
    const probeOk = await probeWorkerSandbox();
    if (!probeOk) {
      const info = await errorInfo(
        runColdCellWorker({
          workerFile: cell,
          input: turnInput(),
          timeoutMs: 5_000,
          maxEgressBytes: 1_048_576,
          opts: { sandbox: "required", env: "prod" },
        }),
      );
      expect(info.code).toBe(DiagCode.E_SANDBOX_UNAVAILABLE);
      return;
    }
    const out = await runColdCellWorker({
      workerFile: cell,
      input: turnInput(),
      timeoutMs: 5_000,
      maxEgressBytes: 1_048_576,
      opts: { sandbox: "required", env: "prod" },
    });
    expect(out.logs).toEqual(["read=false", "net=false"]);
  });

  test("worker stderr secret is redacted before error construction and reported as leak", async () => {
    const dir = makeDir();
    const secret = "stderr-secret-value-123";
    const cell = writeCell(dir, `console.error("boom ${secret}"); process.exit(1);`);
    const info = await errorInfo(
      runColdCellWorker({
        workerFile: cell,
        input: turnInput(),
        timeoutMs: 5_000,
        maxEgressBytes: 1_048_576,
        vaultScan: async (text: string) => {
          const hit = findVaultLeak(text, [buildSecretLeakFormsCore(secret)]);
          return hit === null ? { leaked: false } : { leaked: true, confidence: hit.confidence, kind: hit.kind };
        },
        opts: { sandbox: "cooperative", env: "dev" },
      }),
    );
    expect(info.code).toBe(DiagCode.E_SECRET_LEAK);
    expect(info.message.includes(secret)).toBe(false);
    expect(info.message.includes("[REDACTED]")).toBe(true);
  });
});

const u32 = (n: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n, false);
  return bytes;
};
const entry = (name: string, body: string): Uint8Array => {
  const nameBytes = new TextEncoder().encode(name);
  const bodyBytes = new TextEncoder().encode(body);
  const out = new Uint8Array(8 + nameBytes.byteLength + bodyBytes.byteLength);
  out.set(u32(nameBytes.byteLength), 0);
  out.set(nameBytes, 4);
  out.set(u32(bodyBytes.byteLength), 4 + nameBytes.byteLength);
  out.set(bodyBytes, 8 + nameBytes.byteLength);
  return out;
};
const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};
const v2Raw = (entries: readonly Uint8Array[], count: number): Uint8Array =>
  concat([new TextEncoder().encode("CAPBNDL"), new Uint8Array([2]), u32(count), ...entries]);

describe("bundle archive hardening", () => {
  test("v2 roundtrip is sorted", () => {
    const packed = compressBundleCells({
      "cells/b.js": new TextEncoder().encode("b"),
      "cells/a.js": new TextEncoder().encode("a"),
    });
    const unpacked = unpackBundleZst(packed, "/tmp/bundle-out");
    expect(unpacked.format).toBe("v2");
    expect(unpacked.files.map((file) => file.filePath)).toEqual([
      join(resolve("/tmp/bundle-out"), "cells", "a.js"),
      join(resolve("/tmp/bundle-out"), "cells", "b.js"),
    ]);
  });

  test("v1 archive without CAPBNDL magic is rejected", () => {
    const v1 = new Uint8Array(Bun.zstdCompressSync(concat([entry("cells/a.js", "a")])));
    expect(syncErrorCode(() => unpackBundleZst(v1, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("duplicate, unsorted, count-mismatch and trailing garbage archives are rejected", () => {
    const duplicate = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("a.js", "1"), entry("a.js", "2")], 2)));
    expect(syncErrorCode(() => unpackBundleZst(duplicate, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const unsorted = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("b.js", "1"), entry("a.js", "2")], 2)));
    expect(syncErrorCode(() => unpackBundleZst(unsorted, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const trailing = new Uint8Array(Bun.zstdCompressSync(concat([v2Raw([entry("a.js", "1")], 1), new Uint8Array([9, 9, 9])])));
    expect(syncErrorCode(() => unpackBundleZst(trailing, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const packed = compressBundleCells({ "a.js": new TextEncoder().encode("a") });
    const frameTrailing = concat([packed, new Uint8Array([1, 2, 3])]);
    expect(syncErrorCode(() => unpackBundleZst(frameTrailing, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const countMismatch = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("a.js", "1")], 2)));
    expect(syncErrorCode(() => unpackBundleZst(countMismatch, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("case-folded duplicates and Windows-unportable entry paths are rejected", () => {
    const foldDuplicate = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("Cells/a.js", "1"), entry("cells/A.js", "2")], 2)));
    expect(syncErrorCode(() => unpackBundleZst(foldDuplicate, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
    for (const name of ["cells/con.js", "cells/a:b.js", "cells/name."]) {
      const raw = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry(name, "1")], 1)));
      expect(syncErrorCode(() => unpackBundleZst(raw, "/tmp/bundle-out"))).toBe(DiagCode.E_SCHEMA_DRIFT);
      expect(syncErrorCode(() => compressBundleCells({ [name]: new TextEncoder().encode("1") }))).toBe(DiagCode.E_SCHEMA_DRIFT);
    }
    expect(
      syncErrorCode(() =>
        compressBundleCells({ "Cells/a.js": new TextEncoder().encode("1"), "cells/A.js": new TextEncoder().encode("2") }),
      ),
    ).toBe(DiagCode.E_SCHEMA_DRIFT);
  });

  test("zstd bomb and oversized entries hit decompressed caps", () => {
    const bombBody = new Uint8Array(70_000_000);
    const bombRaw = concat([
      new TextEncoder().encode("CAPBNDL"),
      new Uint8Array([2]),
      u32(1),
      u32(4),
      new TextEncoder().encode("a.js"),
      u32(bombBody.byteLength),
      bombBody,
    ]);
    const bomb = new Uint8Array(Bun.zstdCompressSync(bombRaw));
    expect(bomb.byteLength < 1_000_000).toBe(true);
    expect(syncErrorCode(() => unpackBundleZst(bomb, "/tmp/bundle-out"))).toBe(DiagCode.E_EGRESS_OVERFLOW);
    expect(syncErrorCode(() => compressBundleCells({ "a.js": new Uint8Array(33_554_433) }))).toBe(DiagCode.E_EGRESS_OVERFLOW);
  });
});

describe("hydrate bundle signature verification", () => {
  test("injected verifier runs before writing; tampered and unsigned artifacts are rejected", () => {
    const stateDir = makeDir();
    mkdirSync(join(stateDir, "private", "keys"), { recursive: true });
    const pair = generateEd25519KeyPairSync();
    writeFileSync(join(stateDir, "private", "keys", "bundle-signing.key"), pair.privateKeyPem, { mode: 0o600 });
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    const enc = new TextEncoder();
    const sha = "a".repeat(64);
    const registry = canonicalizeJcs({ bundle_sha256: sha });
    const contracts = "export interface Views {}\n";
    const files: Record<string, Uint8Array> = {
      "cells/order.js": enc.encode("export const order = 1;\n"),
      "contracts.d.ts": enc.encode(contracts),
      "registry.json": enc.encode(registry),
      "vault_refs.json": enc.encode("[]"),
    };
    const manifest = {
      version: 2,
      bundle_sha256: sha,
      registry_sha256: sha256Bytes(enc.encode(registry)),
      contracts_sha256: sha256Bytes(enc.encode(contracts)),
      files: Object.entries(files)
        .map(([path, bytes]) => ({ path, sha256: sha256Bytes(bytes), size: bytes.byteLength }))
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    };
    const sig = canonicalizeJcs({
      version: 2,
      manifest,
      signature: signEd25519Sync(pair.privateKeyPem, canonicalizeJcs(manifest)),
      public_key: pair.publicKeyBase64,
    });
    const insertBundle = (bundleSha: string, artifacts: Record<string, Uint8Array>): void => {
      const db = new Database(store.dbPath);
      try {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, 1)",
          [bundleSha, registry, contracts, compressBundleCells(artifacts)],
        );
      } finally {
        db.close();
      }
    };
    const verify: HydratedBundleVerifier = ({ bundle, files: hydrated }) => {
      const sigBytes = hydrated.get("bundle.sig.json");
      if (sigBytes === undefined) throw new Error("unsigned bundle rejected");
      const parsed = parseBundleSigFileCore(new TextDecoder().decode(sigBytes));
      if (!verifyEd25519Sync(parsed.public_key, canonicalizeJcs(parsed.manifest), parsed.signature))
        throw new Error("bundle signature invalid");
      const record: Record<string, Uint8Array> = {};
      for (const [path, bytes] of hydrated) if (path !== "bundle.sig.json") record[path] = bytes;
      assertBundleManifestMatchesCore(
        parsed.manifest,
        buildBundleManifestFromFilesCore({ bundleSha256: parsed.manifest.bundle_sha256, files: record }, sha256Bytes),
      );
      expect(bundle.bundle_sha256.length).toBe(64);
    };
    try {
      insertBundle(sha, { ...files, "bundle.sig.json": enc.encode(sig) });
      const dest = join(stateDir, "public", "bundles", sha);
      hydrateBundleArtifacts(store, sha, dest, verify);
      expect(readFileSync(join(dest, "cells", "order.js"), "utf8")).toContain("order = 1");
      const tamperedSha = "b".repeat(64);
      insertBundle(tamperedSha, {
        ...files,
        "cells/order.js": enc.encode("export const order = 2;\n"),
        "bundle.sig.json": enc.encode(sig),
      });
      const tamperedDest = join(stateDir, "public", "bundles", tamperedSha);
      expect(() => hydrateBundleArtifacts(store, tamperedSha, tamperedDest, verify)).toThrow();
      expect(existsSync(join(tamperedDest, "cells", "order.js"))).toBe(false);
      const unsignedSha = "c".repeat(64);
      insertBundle(unsignedSha, files);
      expect(() => hydrateBundleArtifacts(store, unsignedSha, join(stateDir, "unsigned"), verify)).toThrow("unsigned bundle rejected");
      expect(existsSync(join(stateDir, "unsigned", "cells", "order.js"))).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("signal insert partition_key", () => {
  test("embedded, payload-derived, and singleton partition keys are written at insert", () => {
    const stateDir = makeDir();
    mkdirSync(join(stateDir, "private"), { recursive: true });
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    const sha = "d".repeat(64);
    const cell = (concurrency: object) => ({
      schema_ver: 1,
      concurrency,
      required_rights: [],
      state_schema: null,
      transitions: {},
      messages: {},
      subscribes: {},
      prefetch: {},
    });
    const registry = canonicalizeJcs({
      bundle_sha256: sha,
      limits: DEFAULT_SYSTEM_LIMITS,
      blobs: DEFAULT_SYSTEM_BLOBS,
      cells: { order: cell({ mode: "partitioned", partition_by: "order_id" }), solo: cell({ mode: "singleton" }) },
      views: {},
      resources: {},
    });
    const base = {
      target_cell: null,
      permit_id: "p1",
      root_id: "p1",
      scope_key: "s1",
      corr_id: "c1",
      causation_id: null,
      cancel_key: null,
      deliver_at: 1,
      priority: "WORK" as const,
      schema_ver: 1,
      precondition_json: null,
      taint: "clean" as const,
      status: "queued" as const,
      audit_meta_json: null,
    };
    try {
      initRuntimeMeta(
        store,
        "i1",
        JSON.stringify({
          env: "dev",
          profile: "embedded",
          servers: [],
          mirror_sync: false,
          topology_mode: "standalone",
          journal_archive_mode: "disabled",
          sim: { mode: "mock" },
          endpoints: {},
          vault: { backend: "plaintext" },
          max_workers: 2,
        }),
      );
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', x'', 1)",
          [sha, registry],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
      });
      inImmediateTxn(store, (txn) => {
        insertSignalInTxn(store, txn, {
          ...base,
          id: "s_embedded",
          target: "order:9.go",
          payload_ref: "{}",
          partition_key: null,
          idempotency_key: "k1",
        });
        insertSignalInTxn(store, txn, {
          ...base,
          id: "s_payload",
          target: "order.go",
          payload_ref: '{"order_id":"42"}',
          partition_key: null,
          idempotency_key: "k2",
        });
        insertSignalInTxn(store, txn, {
          ...base,
          id: "s_solo",
          target: "solo.go",
          payload_ref: "{}",
          partition_key: null,
          idempotency_key: "k3",
        });
      });
      const rows = withReadonlyViewDb(store, (db) =>
        db.all<{ readonly id: string; readonly target_cell: string; readonly partition_key: string }>(
          "SELECT id, target_cell, partition_key FROM signals ORDER BY id",
        ),
      );
      expect(rows).toEqual([
        { id: "s_embedded", target_cell: "order", partition_key: "9" },
        { id: "s_payload", target_cell: "order", partition_key: "42" },
        { id: "s_solo", target_cell: "solo", partition_key: "_singleton" },
      ]);
    } finally {
      store.close();
    }
  });
});
