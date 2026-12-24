import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import type { SqlScalar } from "./wire.types.js";

export function reqSqlStr(v: SqlScalar | undefined, key?: string): string {
  if (typeof v !== "string")
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite text column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}

export function reqSqlNum(v: SqlScalar | undefined, key?: string): number {
  if (typeof v !== "number" || !Number.isFinite(v))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite numeric column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}

export function reqSqlBlob(v: SqlScalar | undefined, key?: string): Uint8Array {
  if (!(v instanceof Uint8Array))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt sqlite blob column${key === undefined ? "" : ` ${key}`}`,
      culprit: "engine",
    });
  return v;
}
