import { expect, test } from "bun:test";
import type { CellMessages, CellStates, IoOperations, TopicMessages, Views } from "../src/index.js";

type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Resolve<TMap, TFallback> = Exclude<keyof TMap, "_unaugmented"> extends never ? TFallback : Omit<TMap, "_unaugmented">;
type Assert<T extends true> = T;

interface Fallback {
  readonly ok: true;
}
type Augmented = CellMessages & { readonly "order.create": { readonly id: string } };

type Checks = [
  Assert<Exact<Resolve<CellMessages, Fallback>, Fallback>>,
  Assert<Exact<Resolve<TopicMessages, Fallback>, Fallback>>,
  Assert<Exact<Resolve<IoOperations, Fallback>, Fallback>>,
  Assert<Exact<Resolve<Views, Fallback>, Fallback>>,
  Assert<Exact<Resolve<CellStates, Fallback>, Fallback>>,
  Assert<Exact<Resolve<Augmented, Fallback>, { readonly "order.create": { readonly id: string } }>>,
];

test("contracts augmentation types and dist ESM artifact", async () => {
  const checks: Checks = [true, true, true, true, true, true];
  expect(checks).toEqual([true, true, true, true, true, true]);
  const mod = await import("../dist/index.js");
  expect(Object.keys(mod)).toEqual([]);
});
