import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError, hasOwn, pickOneOf } from "@capcli/protocol";

const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};

const isValidEffectObj = (item: Effect): boolean => {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  return hasOwn(item, "kind") && pickOneOf(EFFECT_KINDS, item.kind) !== undefined;
};

const expandEffect = (item: EffectLike): readonly Effect[] => {
  if (!item) return [];
  if (Array.isArray(item)) {
    return item.map((nested) => (isValidEffectObj(nested) ? nested : fail("invalid nested effect")));
  }
  if ("kind" in item) return isValidEffectObj(item) ? [item] : fail("invalid effect");
  return fail("invalid effect");
};

export function flattenEffects(raw: readonly EffectLike[] | object): readonly Effect[] {
  if (Array.isArray(raw)) return Object.freeze(raw.flatMap(expandEffect));
  if (typeof raw === "object" && raw !== null && "then" in raw && typeof raw.then === "function") {
    return fail("cell handlers must be synchronous and pure");
  }
  return fail("cell handler must return EffectLike[]");
}
