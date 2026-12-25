import { EFFECT_KINDS, type Effect, hasOwn, isArrayOf, pickOneOf } from "@capcli/protocol";
import { fail, isRecord } from "./fail.core.js";

const isEffect = (item: unknown): item is Effect => {
  if (!isRecord(item) || !hasOwn(item, "kind")) return false;
  const kind = item["kind"];
  return typeof kind === "string" && pickOneOf(EFFECT_KINDS, kind) !== undefined;
};

const expandEffect = (item: unknown): readonly Effect[] => {
  if (item === false || item === null || item === undefined) return [];
  if (isArrayOf(item)) return item.map((nested) => (isEffect(nested) ? nested : fail("invalid nested effect")));
  return isEffect(item) ? [item] : fail("invalid effect");
};

/** Handler return value narrowed from `unknown`: EffectLike[] only, never a promise. */
export function flattenEffects(raw: unknown): readonly Effect[] {
  if (isArrayOf(raw)) return Object.freeze(raw.flatMap(expandEffect));
  if (isRecord(raw) && typeof raw["then"] === "function") return fail("cell handlers must be synchronous and pure");
  return fail("cell handler must return EffectLike[]");
}
