import { type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";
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
