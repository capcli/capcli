import { EFFECT_KINDS, type Effect, type EffectLike, createCapcliError, hasOwn } from "@capcli/protocol";

const EFFECT_KIND_SET = new Set<string>(EFFECT_KINDS);

const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};

export function flattenEffects(raw: readonly EffectLike[] | object): readonly Effect[] {
  if (Array.isArray(raw)) {
    const out: Effect[] = [];
    for (const item of raw) {
      if (!item) continue;
      if (Array.isArray(item)) {
        for (const nested of item) {
          if (typeof nested !== "object" || nested === null || !hasOwn(nested, "kind") || !EFFECT_KIND_SET.has(nested.kind))
            return fail("invalid nested effect");
          out.push(nested);
        }
        continue;
      }
      if (typeof item !== "object" || !hasOwn(item, "kind") || !EFFECT_KIND_SET.has(item.kind)) return fail("invalid effect");
      out.push(item);
    }
    return Object.freeze(out);
  }
  if (typeof raw === "object" && raw !== null && "then" in raw && typeof raw.then === "function") {
    return fail("cell handlers must be synchronous and pure");
  }
  return fail("cell handler must return EffectLike[]");
}
