import { type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
import type { DefaultViewId } from "./surface.types";

export function isDefaultViewIdCore(_viewId: string): _viewId is DefaultViewId {
  throw new UnimplementedError("surface.isDefaultView");
}

export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
  throw new UnimplementedError("surface.defaultViews");
}

export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEntry {
  throw new UnimplementedError("surface.defaultViewEntry");
}

export type InspectTargetRoute =
  | { readonly kind: "pending_applies" }
  | { readonly kind: "resource"; readonly id: string }
  | { readonly kind: "view_meta"; readonly id: string }
  | { readonly kind: "view_query"; readonly viewId: DefaultViewId | string; readonly params: JcsObject };

export function resolveInspectTargetCore(target: string): InspectTargetRoute {
  if (target === "pending_applies") return { kind: "pending_applies" };
  if (target.startsWith("resource:")) return { kind: "resource", id: target.slice(9) };
  if (target.startsWith("view:")) return { kind: "view_meta", id: target.slice(5) };
  if (target === "inbox" || target === "dlq" || target === "quarantined" || target === "ambiguous") {
    return { kind: "view_query", viewId: "primitive_failures", params: { bucket: target } };
  }
  const colon = target.indexOf(":");
  if (colon > 0)
    return {
      kind: "view_query",
      viewId: "overview",
      params: { cell_type: target.slice(0, colon), partition_key: target.slice(colon + 1) },
    };
  return {
    kind: "view_query",
    viewId: isDefaultViewIdCore(target) ? target : "diagnostic_trace",
    params: isDefaultViewIdCore(target) ? {} : { corr_id: target },
  };
}
