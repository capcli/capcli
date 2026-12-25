import { type PrefetchParamBinding, assertFieldPath, fromEntries, objectEntries } from "@capcli/protocol";
import type { PrefetchBind, PrefetchScalar } from "./builder.phase.types.js";
import { assertNonEmptyCore, fail, isRecord } from "./fail.core.js";

const isPrefetchScalar = (value: unknown): value is PrefetchScalar =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0));

const pathBinding = <TSource extends "payload" | "state">(
  source: TSource,
  path: string,
  fallback: PrefetchScalar | undefined,
): { readonly source: TSource; readonly path: string; readonly fallback?: PrefetchScalar | undefined } =>
  Object.freeze({
    source,
    path: assertFieldPath(assertNonEmptyCore(path, `bind.${source} path`), `bind.${source} path`),
    ...(fallback !== undefined
      ? { fallback: isPrefetchScalar(fallback) ? fallback : fail(`bind.${source} fallback must be a scalar`) }
      : {}),
  });

/**
 * Explicit prefetch param descriptors: `bind.payload("buyer.account_id")`
 * resolves the dotted path from the turn payload, `bind.state(...)` from
 * current state (optional scalar fallback for null state), `bind.const(v)`
 * pins a constant. Plain manifest data — never probed by executing caller
 * code against sentinel proxies.
 */
export const bind: PrefetchBind = Object.freeze({
  payload: (path: string, fallback?: PrefetchScalar) => pathBinding("payload", path, fallback),
  state: (path: string, fallback?: PrefetchScalar) => pathBinding("state", path, fallback),
  const: (value: PrefetchScalar) =>
    Object.freeze({ source: "const" as const, value: isPrefetchScalar(value) ? value : fail("bind.const value must be a scalar") }),
});

const DESCRIPTOR_KEYS: Readonly<Record<string, readonly string[]>> = {
  payload: ["source", "path", "fallback"],
  state: ["source", "path", "fallback"],
  const: ["source", "value"],
};

/** Validate one descriptor arriving as `unknown` (untyped JS callers, hand-built specs). */
const normalizeBinding = (label: string, key: string, value: unknown): PrefetchParamBinding => {
  if (!isRecord(value)) return fail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`);
  const source = value["source"];
  if (source !== "payload" && source !== "state" && source !== "const")
    return fail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`);
  const allowed = DESCRIPTOR_KEYS[source] ?? [];
  const extra = Object.keys(value).find((k) => !allowed.includes(k));
  if (extra !== undefined) return fail(`prefetch param ${label}.${key} descriptor has unknown key ${extra}`);
  if (source === "const") {
    const constant = value["value"];
    return isPrefetchScalar(constant)
      ? Object.freeze({ source, value: constant })
      : fail(`prefetch param ${label}.${key} const value must be a scalar`);
  }
  return normalizePathBinding(label, key, source, value);
};

const normalizePathBinding = (
  label: string,
  key: string,
  source: "payload" | "state",
  value: Readonly<Record<string, unknown>>,
): PrefetchParamBinding => {
  const path = value["path"];
  if (typeof path !== "string" || path.length === 0)
    return fail(`prefetch param ${label}.${key} ${source} path must be a non-empty string`);
  const fallback = value["fallback"];
  if (fallback !== undefined && !isPrefetchScalar(fallback)) return fail(`prefetch param ${label}.${key} fallback must be a scalar`);
  return pathBinding(source, path, fallback);
};

/** Normalize a slot's param descriptor record into manifest bindings (the casing/shape boundary for prefetch). */
export const normalizePrefetchParams = (params: unknown, label: string): Readonly<Record<string, PrefetchParamBinding>> => {
  if (!isRecord(params)) return fail(`prefetch params ${label} must be a record of bind descriptors`);
  return Object.freeze(
    fromEntries(
      objectEntries(params).map(([key, value]): readonly [string, PrefetchParamBinding] => [
        assertNonEmptyCore(key, `${label} prefetch param`),
        normalizeBinding(label, key, value),
      ]),
    ),
  );
};
