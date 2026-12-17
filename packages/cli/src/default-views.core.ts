import { type DefaultViewId, type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";

export function isDefaultViewIdCore(_viewId: string): _viewId is DefaultViewId {
  throw new UnimplementedError("surface.isDefaultView");
}

export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
  throw new UnimplementedError("surface.defaultViews");
}

export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEntry {
  throw new UnimplementedError("surface.defaultViewEntry");
}

export function resolveInspectTargetCore(_target: string): {
  readonly kind: "view" | "resource_meta" | "view_meta" | "pending_applies";
  readonly viewId: string;
  readonly params: JcsObject;
} {
  throw new UnimplementedError("surface.resolveInspectTarget");
}
