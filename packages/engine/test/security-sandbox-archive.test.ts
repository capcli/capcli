import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, type TurnInputEnvelope } from "@capcli/protocol";
import { compressBytesMapZstAdapter, unpackBundleZstAdapter } from "../src/bundle-archive.adapter.js";
import { probeWorkerSandboxAdapter, resolveWorkerSandboxModeAdapter } from "../src/isolation.adapter.js";
import { runColdCellWorker } from "../src/worker.wire.js";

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
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("worker sandbox modes", () => {
  test("defaults and env tightening never downgrade prod or configured required", () => {
    withEnv({ CAPCLI_WORKER_SANDBOX: undefined, CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxModeAdapter(undefined, "prod")).toBe("required");
      expect(resolveWorkerSandboxModeAdapter(undefined, "dev")).toBe("cooperative");
      expect(resolveWorkerSandboxModeAdapter(undefined, "sim")).toBe("cooperative");
      expect(resolveWorkerSandboxModeAdapter("cooperative", "prod")).toBe("cooperative");
    });
    withEnv({ CAPCLI_WORKER_SANDBOX: "cooperative", CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxModeAdapter(undefined, "prod")).toBe("required");
      expect(resolveWorkerSandboxModeAdapter("required", "dev")).toBe("required");
    });
    withEnv({ CAPCLI_WORKER_SANDBOX: "required", CAPCLI_ENV: undefined }, () => {
      expect(resolveWorkerSandboxModeAdapter(undefined, "dev")).toBe("required");
      expect(resolveWorkerSandboxModeAdapter("cooperative", "dev")).toBe("required");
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
      const out = await runColdCellWorker(cell, turnInput(), 5_000, 1_048_576, [], { sandbox: "cooperative", env: "dev" });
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
    const probeOk = await probeWorkerSandboxAdapter();
    if (!probeOk) {
      const info = await errorInfo(runColdCellWorker(cell, turnInput(), 5_000, 1_048_576, [], { sandbox: "required", env: "prod" }));
      expect(info.code).toBe("E_WORKER_CRASH");
      expect(info.message.includes("E_SANDBOX_UNAVAILABLE")).toBe(true);
      return;
    }
    const out = await runColdCellWorker(cell, turnInput(), 5_000, 1_048_576, [], { sandbox: "required", env: "prod" });
    expect(out.logs).toEqual(["read=false", "net=false"]);
  });

  test("worker stderr secret is redacted before error construction and reported as leak", async () => {
    const dir = makeDir();
    const secret = "stderr-secret-value-123";
    const cell = writeCell(dir, `console.error("boom ${secret}"); process.exit(1);`);
    const info = await errorInfo(runColdCellWorker(cell, turnInput(), 5_000, 1_048_576, [secret], { sandbox: "cooperative", env: "dev" }));
    expect(info.code).toBe("E_SECRET_LEAK");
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
  test("v2 roundtrip is sorted and flagged non-legacy", () => {
    const packed = compressBytesMapZstAdapter({
      "cells/b.js": new TextEncoder().encode("b"),
      "cells/a.js": new TextEncoder().encode("a"),
    });
    const unpacked = unpackBundleZstAdapter(packed, "/tmp/bundle-out");
    expect(unpacked.format).toBe("v2");
    expect(unpacked.legacy).toBe(false);
    expect(unpacked.files.map((file) => file.filePath)).toEqual(["/tmp/bundle-out/cells/a.js", "/tmp/bundle-out/cells/b.js"]);
  });

  test("legacy v1 is flagged and can be refused explicitly", () => {
    const legacy = new Uint8Array(Bun.zstdCompressSync(concat([entry("cells/a.js", "a")])));
    const unpacked = unpackBundleZstAdapter(legacy, "/tmp/bundle-out");
    expect(unpacked.format).toBe("legacy-v1");
    expect(unpacked.legacy).toBe(true);
    expect(syncErrorCode(() => unpackBundleZstAdapter(legacy, "/tmp/bundle-out", { allowLegacy: false }))).toBe("E_SCHEMA_DRIFT");
  });

  test("duplicate, unsorted, count-mismatch and trailing garbage archives are rejected", () => {
    const duplicate = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("a.js", "1"), entry("a.js", "2")], 2)));
    expect(syncErrorCode(() => unpackBundleZstAdapter(duplicate, "/tmp/bundle-out"))).toBe("E_SCHEMA_DRIFT");
    const unsorted = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("b.js", "1"), entry("a.js", "2")], 2)));
    expect(syncErrorCode(() => unpackBundleZstAdapter(unsorted, "/tmp/bundle-out"))).toBe("E_SCHEMA_DRIFT");
    const trailing = new Uint8Array(Bun.zstdCompressSync(concat([v2Raw([entry("a.js", "1")], 1), new Uint8Array([9, 9, 9])])));
    expect(syncErrorCode(() => unpackBundleZstAdapter(trailing, "/tmp/bundle-out"))).toBe("E_SCHEMA_DRIFT");
    const packed = compressBytesMapZstAdapter({ "a.js": new TextEncoder().encode("a") });
    const frameTrailing = concat([packed, new Uint8Array([1, 2, 3])]);
    expect(syncErrorCode(() => unpackBundleZstAdapter(frameTrailing, "/tmp/bundle-out"))).toBe("E_SCHEMA_DRIFT");
    const countMismatch = new Uint8Array(Bun.zstdCompressSync(v2Raw([entry("a.js", "1")], 2)));
    expect(syncErrorCode(() => unpackBundleZstAdapter(countMismatch, "/tmp/bundle-out"))).toBe("E_SCHEMA_DRIFT");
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
    expect(syncErrorCode(() => unpackBundleZstAdapter(bomb, "/tmp/bundle-out"))).toBe("E_EGRESS_OVERFLOW");
    expect(syncErrorCode(() => compressBytesMapZstAdapter({ "a.js": new Uint8Array(33_554_433) }))).toBe("E_EGRESS_OVERFLOW");
  });
});
