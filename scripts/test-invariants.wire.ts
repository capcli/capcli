import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./shared.wire.js";

export function deepFreeze<T extends object>(value: T): T {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (typeof child === "object" && child !== null) deepFreeze(child);
  }
  Object.freeze(value);
  return value;
}

export async function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(process.env["CAPCLI_TEST_TMP_ROOT"] ?? tmpdir(), "capcli-test-"));
  try {
    return await fn(dir);
  } finally {
    removeTree(dir);
  }
}

export async function assertIdempotent<TIn extends object, TOut>(fn: (input: TIn) => TOut | Promise<TOut>, input: TIn): Promise<TOut> {
  const frozen = deepFreeze(input);
  const first = await fn(frozen);
  expect(await fn(frozen)).toStrictEqual(first);
  const [c1, c2] = await Promise.all([fn(frozen), fn(frozen)]);
  expect(c1).toStrictEqual(first);
  expect(c2).toStrictEqual(first);
  return first;
}

export function assertRoundTrip<T extends object, TWire>(encode: (v: T) => TWire, decode: (w: TWire) => T, value: T): void {
  const frozen = deepFreeze(value);
  expect(decode(encode(frozen))).toStrictEqual(frozen);
}

export async function assertDecisionParity<TIn extends object, TOut>(
  liveFn: (input: TIn) => TOut | Promise<TOut>,
  dryRunFn: (input: TIn) => TOut | Promise<TOut>,
  inputs: readonly TIn[],
): Promise<void> {
  for (const input of inputs) {
    const frozen = deepFreeze(input);
    expect(await dryRunFn(frozen)).toStrictEqual(await liveFn(frozen));
  }
}
