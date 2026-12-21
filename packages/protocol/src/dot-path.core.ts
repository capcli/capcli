import { isPlainObjectCore } from "./primitives.core.js";
import type { JcsValue, LookupResult } from "./wire.types.js";

const BLOCKED_SEGMENT_RE = /^(?:__proto__|constructor|prototype)$/;

const stripJsonPathPrefix = (pathExpr: string): string => {
  if (pathExpr === "$") return "";
  if (pathExpr.startsWith("$.")) return pathExpr.slice(2);
  return pathExpr;
};

const isValidDotPath = (path: string): boolean =>
  path.length > 0 && !path.startsWith(".") && !path.endsWith(".") && !path.includes("..") && path.length <= 256;

export function getDotPathCore(root: JcsValue, pathExpr: string): LookupResult<JcsValue> {
  const path = stripJsonPathPrefix(pathExpr);
  if (pathExpr !== "$" && !isValidDotPath(path)) return { found: false };
  let current: JcsValue = root;
  for (const segment of path.length === 0 ? [] : path.split(".")) {
    if (BLOCKED_SEGMENT_RE.test(segment)) return { found: false };
    if (!isPlainObjectCore(current)) return { found: false };
    if (!Object.hasOwn(current, segment)) return { found: false };
    const next: JcsValue | undefined = current[segment];
    if (next === undefined) return { found: false };
    current = next;
  }
  return { found: true, value: current };
}
