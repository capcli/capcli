import { assertEntityId } from "./ids.core.js";
import { canonicalizeJcs } from "./jcs.core.js";
import { fromEntries, objectEntries } from "./object.core.js";
import type { JcsObject, TurnViewData } from "./wire.types.js";

export function toPrefetchedViewsMap(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
  viewIds?: Readonly<Record<string, string>>,
): Readonly<Record<string, TurnViewData>> {
  if (prefetched === undefined) return Object.freeze({});
  return Object.freeze(
    fromEntries(
      objectEntries(prefetched).map(([slot, data]): readonly [string, TurnViewData] => [
        assertEntityId(slot, "prefetched view slot"),
        Object.freeze({
          items: data.items,
          result_sha256: sha256Hex(canonicalizeJcs({ items: data.items, pagination: { has_more: false, next_cursor: null } })),
          view_id: viewIds?.[slot] ?? slot,
          params: Object.freeze({}),
        }),
      ]),
    ),
  );
}
