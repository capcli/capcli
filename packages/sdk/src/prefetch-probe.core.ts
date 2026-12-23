import { fromEntries, isArrayOf, objectEntries, ownPropValue } from "@capcli/protocol";
import type { JcsValue, PrefetchParamBinding } from "@capcli/protocol";
import { fail } from "./fail.core.js";

type Scalar = string | number | boolean | null;
type ProbeValue = JcsValue | object;

interface ProbePath {
  readonly source: "payload" | "state";
  readonly path: string;
}

const PATH_MARKER: unique symbol = Symbol("capcli.prefetchProbePath");

const makeProbe = (source: "payload" | "state", path: string): object =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === PATH_MARKER) return { source, path } satisfies ProbePath;
        if (prop === Symbol.toPrimitive) return () => fail(`prefetch param fn must not compute from ${source}.${path}`);
        if (typeof prop !== "string")
          return fail(`prefetch param fn must return payload/state paths or constants, got symbol access at ${source}.${path}`);
        if (prop === "then") return undefined;
        return makeProbe(source, path.length === 0 ? prop : `${path}.${prop}`);
      },
      has: () => true,
      getOwnPropertyDescriptor: (_t, prop) =>
        prop === PATH_MARKER ? { value: { source, path } satisfies ProbePath, configurable: true, enumerable: true } : undefined,
    },
  );

const probePathOf = (value: object): ProbePath | undefined => {
  const hitProp = ownPropValue(value, PATH_MARKER);
  const hit = typeof hitProp === "object" && hitProp !== null ? hitProp : undefined;
  if (hit === undefined) return undefined;
  const path = ownPropValue(hit, "path");
  const source = ownPropValue(hit, "source");
  return typeof path === "string" && path.length > 0 && (source === "payload" || source === "state") ? { source, path } : undefined;
};

const isScalar = (v: ProbeValue | undefined): v is Scalar =>
  v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

type PrefetchFnLike = (payload: object, state: object | null) => Readonly<Record<string, ProbeValue | undefined>>;

const runProbe = (fn: PrefetchFnLike, label: string, state: object | null): Readonly<Record<string, ProbeValue | undefined>> => {
  let out: Readonly<Record<string, ProbeValue | undefined>>;
  try {
    out = Reflect.apply(fn, undefined, [makeProbe("payload", ""), state]);
  } catch (err) {
    return fail(
      `prefetch param fn ${label} must return payload/state paths or constants: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof out !== "object" || out === null || isArrayOf(out) || probePathOf(out) !== undefined) {
    return fail(`prefetch param fn ${label} must return a plain params object`);
  }
  return fromEntries(objectEntries(out));
};

const bindingOf = (
  label: string,
  key: string,
  value: ProbeValue | undefined,
  nullStateValue: ProbeValue | undefined,
): PrefetchParamBinding | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "object" && value !== null) {
    const hit = probePathOf(value);
    if (hit === undefined) return fail(`prefetch param ${label}.${key} must be a payload/state path or constant`);
    const fallback = hit.source === "state" && isScalar(nullStateValue) ? nullStateValue : undefined;
    return Object.freeze({
      source: hit.source,
      path: hit.path,
      ...(fallback !== undefined ? { fallback } : {}),
    });
  }
  return isScalar(value)
    ? Object.freeze({ source: "const" as const, value })
    : fail(`prefetch param ${label}.${key} must be a payload/state path or constant`);
};

const probeNullState = (fn: PrefetchFnLike, label: string): Readonly<Record<string, ProbeValue | undefined>> => {
  try {
    return runProbe(fn, label, null);
  } catch {
    return {};
  }
};

export function probePrefetchParamsCore(fn: PrefetchFnLike, label: string): Readonly<Record<string, PrefetchParamBinding>> {
  const bound = runProbe(fn, label, makeProbe("state", ""));
  const nullState = probeNullState(fn, label);
  const entries = objectEntries(bound).flatMap(([key, value]) => {
    const binding = bindingOf(label, key, value, nullState[key]);
    return binding === undefined ? [] : [[key, binding] as const];
  });
  return Object.freeze(fromEntries(entries));
}
