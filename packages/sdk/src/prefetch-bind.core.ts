import {
  type JcsObject,
  type PrefetchParamBinding,
  assertClosedKeys,
  assertFieldPath,
  contractFail,
  fromEntries,
  isPlainRecord,
  objectEntries,
  reqEnum,
  reqNonEmptyStr,
  reqObjValue,
} from "@capcli/protocol";
import type { PrefetchBind, PrefetchScalar } from "./builder.phase.types.js";
import { assertNonEmptyCore } from "./fail.core.js";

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
      ? { fallback: isPrefetchScalar(fallback) ? fallback : contractFail(`bind.${source} fallback must be a scalar`) }
      : {}),
  });

export const bind: PrefetchBind = Object.freeze({
  payload: (path: string, fallback?: PrefetchScalar) => pathBinding("payload", path, fallback),
  state: (path: string, fallback?: PrefetchScalar) => pathBinding("state", path, fallback),
  const: (value: PrefetchScalar) =>
    Object.freeze({ source: "const" as const, value: isPrefetchScalar(value) ? value : contractFail("bind.const value must be a scalar") }),
});

const DESCRIPTOR_KEYS: Readonly<Record<"payload" | "state" | "const", readonly string[]>> = {
  payload: ["source", "path", "fallback"],
  state: ["source", "path", "fallback"],
  const: ["source", "value"],
};

const normalizeBinding = (label: string, key: string, value: unknown): PrefetchParamBinding => {
  if (!isPlainRecord(value)) return contractFail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`);
  const descriptor = reqObjValue(value, `prefetch param ${label}.${key}`);
  const source = reqEnum(descriptor, "source", ["payload", "state", "const"] as const, {
    fail: () => contractFail(`prefetch param ${label}.${key} must be a bind.payload/bind.state/bind.const descriptor`),
  });
  assertClosedKeys(descriptor, DESCRIPTOR_KEYS[source], `prefetch param ${label}.${key} descriptor`);
  if (source === "const") {
    const constant = descriptor["value"];
    return isPrefetchScalar(constant)
      ? Object.freeze({ source, value: constant })
      : contractFail(`prefetch param ${label}.${key} const value must be a scalar`);
  }
  return normalizePathBinding(label, key, source, descriptor);
};

const normalizePathBinding = (label: string, key: string, source: "payload" | "state", value: JcsObject): PrefetchParamBinding => {
  const path = reqNonEmptyStr(value, "path", {
    fail: () => contractFail(`prefetch param ${label}.${key} ${source} path must be a non-empty string`),
  });
  const fallback = value["fallback"];
  if (fallback !== undefined && !isPrefetchScalar(fallback))
    return contractFail(`prefetch param ${label}.${key} fallback must be a scalar`);
  return pathBinding(source, path, fallback);
};

export const normalizePrefetchParams = (params: unknown, label: string): Readonly<Record<string, PrefetchParamBinding>> => {
  if (!isPlainRecord(params)) return contractFail(`prefetch params ${label} must be a record of bind descriptors`);
  return Object.freeze(
    fromEntries(
      objectEntries(params).map(([key, value]): readonly [string, PrefetchParamBinding] => [
        assertNonEmptyCore(key, `${label} prefetch param`),
        normalizeBinding(label, key, value),
      ]),
    ),
  );
};
