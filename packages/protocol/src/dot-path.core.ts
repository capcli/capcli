import { createCapcliError } from "./diagnostics.core.js";
import { isJcsObject } from "./primitives.core.js";
import type { JcsObject, JcsValue, LookupResult } from "./wire.types.js";

const BLOCKED_SEGMENT_RE = /^(?:__proto__|constructor|prototype)$/;

const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

const stripJsonPathPrefix = (pathExpr: string): string => {
  if (pathExpr === "$") return "";
  if (pathExpr.startsWith("$.")) return pathExpr.slice(2);
  return pathExpr;
};

const isValidDotPath = (path: string): boolean =>
  path.length > 0 && !path.startsWith(".") && !path.endsWith(".") && !path.includes("..") && path.length <= 256;

const stepDotPath = (current: JcsValue, segment: string): LookupResult<JcsValue> => {
  if (BLOCKED_SEGMENT_RE.test(segment)) return { found: false };
  if (Array.isArray(current)) {
    const items: readonly JcsValue[] = current;
    if (!ARRAY_INDEX_RE.test(segment)) return { found: false };
    const index = Number(segment);
    const item: JcsValue | undefined = index < items.length ? items[index] : undefined;
    return item === undefined ? { found: false } : { found: true, value: item };
  }
  if (!isJcsObject(current) || !Object.hasOwn(current, segment)) return { found: false };
  const next: JcsValue | undefined = current[segment];
  return next === undefined ? { found: false } : { found: true, value: next };
};

export function getDotPath(root: JcsValue, pathExpr: string): LookupResult<JcsValue> {
  const path = stripJsonPathPrefix(pathExpr);
  if (pathExpr !== "$" && !isValidDotPath(path)) return { found: false };
  let current: JcsValue = root;
  for (const segment of path.length === 0 ? [] : path.split(".")) {
    const step = stepDotPath(current, segment);
    if (!step.found) return { found: false };
    current = step.value;
  }
  return { found: true, value: current };
}

export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  if (!dot.found) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `pick path not found: ${pickPath}` });
  return dot.value;
}

const ARRAY_INDEX_SEG_RE = /^[0-9]+$/;

export function normalizeDotPath(path: string, rejectArrayIndex = false): string {
  const stripped = path.startsWith("/") ? path.slice(1) : path;
  const normalized = stripped.replaceAll("/", ".");
  if (rejectArrayIndex && normalized.split(".").some((seg) => ARRAY_INDEX_SEG_RE.test(seg))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `Array index path "${path}" is forbidden`, culprit: "caller" });
  }
  return normalized;
}
