import { EFFECT_KINDS, type Effect, contractFail, hasOwn, isArrayOf, isPlainRecord, pickOneOf, propertyValueCore } from "@capcli/protocol";

const isEffect = (item: unknown): item is Effect => {
  if (!isPlainRecord(item) || !hasOwn(item, "kind")) return false;
  const kind = item["kind"];
  return typeof kind === "string" && pickOneOf(EFFECT_KINDS, kind) !== undefined;
};

const isThenable = (value: unknown): boolean => typeof propertyValueCore(value, "then") === "function";

const expandEffect = (item: unknown): readonly Effect[] => {
  if (item === false || item === null || item === undefined) return [];
  if (isArrayOf(item)) return item.map((nested) => (isEffect(nested) ? nested : contractFail("invalid nested effect")));
  return isEffect(item) ? [item] : contractFail("invalid effect");
};

export function flattenEffects(raw: unknown): readonly Effect[] {
  if (isArrayOf(raw)) return Object.freeze(raw.flatMap(expandEffect));
  if (isThenable(raw)) return contractFail("cell handlers must be synchronous and pure");
  return contractFail("cell handler must return EffectLike[]");
}
