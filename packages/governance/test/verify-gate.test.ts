import { describe, expect, test } from "bun:test";
import { MAX_CONCURRENT_VERIFY, createVerifyGate, runWithVerifySlot } from "../src/verify-gate.wire.js";

describe("verify gate", () => {
  test("default limit matches the engine verify-slot semantics it replaces", () => {
    const gate = createVerifyGate();
    expect(gate.maxConcurrent).toBe(MAX_CONCURRENT_VERIFY);
    expect(MAX_CONCURRENT_VERIFY).toBe(2);
    const releaseA = gate.acquire();
    const releaseB = gate.acquire();
    expect(gate.active).toBe(2);
    expect(() => gate.acquire()).toThrow("verify concurrency limit reached; retry shortly");
    releaseA();
    expect(gate.active).toBe(1);
    const releaseC = gate.acquire();
    expect(gate.active).toBe(2);
    releaseB();
    releaseC();
    expect(gate.active).toBe(0);
  });

  test("release is idempotent and never drives active negative", () => {
    const gate = createVerifyGate(1);
    const release = gate.acquire();
    release();
    release();
    expect(gate.active).toBe(0);
    const again = gate.acquire();
    expect(gate.active).toBe(1);
    again();
    expect(gate.active).toBe(0);
  });

  test("gates are independent explicit objects, not shared pool state", () => {
    const a = createVerifyGate(1);
    const b = createVerifyGate(1);
    const releaseA = a.acquire();
    const releaseB = b.acquire();
    expect(a.active).toBe(1);
    expect(b.active).toBe(1);
    releaseA();
    releaseB();
  });

  test("invalid limits are rejected", () => {
    expect(() => createVerifyGate(0)).toThrow("verify gate maxConcurrent must be a positive integer");
    expect(() => createVerifyGate(1.5)).toThrow("verify gate maxConcurrent must be a positive integer");
  });

  test("runWithVerifySlot releases on success and on throw", async () => {
    const gate = createVerifyGate(1);
    await expect(runWithVerifySlot(gate, async () => 42)).resolves.toBe(42);
    expect(gate.active).toBe(0);
    await expect(
      runWithVerifySlot(gate, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(gate.active).toBe(0);
  });
});
