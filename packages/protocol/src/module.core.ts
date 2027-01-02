import type { EntityVisibility } from "./engine.types.js";
import type { RegistryJson } from "./system.types.js";

export type ModuleEntityKind = "cells" | "views" | "external_views" | "resources";

export interface ModuleResolution {
  readonly module?: string | undefined;
  readonly visibility?: EntityVisibility | undefined;
}

export function resolveModuleFieldsCore(registry: RegistryJson | null, kind: ModuleEntityKind, entityKey: string): ModuleResolution {
  const modules = registry?.modules;
  if (modules === undefined || modules.length === 0) return {};
  const head = kind === "external_views" ? (entityKey.split(".")[0] ?? entityKey) : entityKey;
  const sep = head.indexOf("__");
  if (sep <= 0) return {};
  const owner = head.slice(0, sep);
  const declared = modules.find((entry) => entry.id === owner);
  if (declared === undefined) return {};
  return { module: owner, visibility: declared.exports[kind].includes(entityKey) ? "public" : "private" };
}
