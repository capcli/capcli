import { createCapcliError } from "@capcli/protocol";

export function asSqlRecord(value: unknown, label = "sqlite"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} row object`, "engine");
  }
  return value as Record<string, unknown>;
}

export function reqSqlStr(rec: Record<string, unknown>, key: string, label = "sqlite"): string {
  const v = rec[key];
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
  return v;
}

export function optSqlStr(rec: Record<string, unknown>, key: string, label = "sqlite"): string | null {
  const v = rec[key];
  if (v !== null && typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
  return v;
}

export function reqSqlNum(rec: Record<string, unknown>, key: string, label = "sqlite"): number {
  const v = rec[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt ${label} column ${key}`, "engine");
  }
  return v;
}
