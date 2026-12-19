import { isPlainObject } from "./validators.core.js";
import type { JcsValue, LookupResult } from "./wire.types.js";

const BLOCKED_SEGMENT_RE = /^(?:__proto__|constructor|prototype)$/;

export function getDotPath(root: JcsValue, pathExpr: string): LookupResult<JcsValue> {
  if (pathExpr.length === 0 || pathExpr.startsWith(".") || pathExpr.endsWith(".") || pathExpr.includes("..") || pathExpr.length > 256) {
    return { found: false };
  }
  let current: JcsValue = root;
  for (const segment of pathExpr.split(".")) {
    if (BLOCKED_SEGMENT_RE.test(segment)) return { found: false };
    if (!isPlainObject(current)) return { found: false };
    if (!Object.hasOwn(current, segment)) return { found: false };
    const next: JcsValue | undefined = current[segment];
    if (next === undefined) return { found: false };
    current = next;
  }
  return { found: true, value: current };
}
