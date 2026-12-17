import { type DefaultViewId, type JcsObject, type RegistryViewEntry, UnimplementedError } from "@capcli/protocol";

export function isDefaultViewIdCore(viewId: string): viewId is DefaultViewId {
  return viewId === "subsequences";
}

export function getDefaultViewsSqlCore(): Readonly<Record<DefaultViewId, string>> {
  throw new UnimplementedError("surface.defaultViews");
}

export function getDefaultViewEntryCore(_viewId: DefaultViewId): RegistryViewEntry {
  throw new UnimplementedError("surface.defaultViewEntry");
}

export function resolveInspectViewTargetCore(_target: string): {
  readonly viewId: string;
  readonly params: JcsObject;
} {
  throw new UnimplementedError("surface.resolveInspectViewTarget");
}
