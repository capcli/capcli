import { contractFail } from "./diagnostics.core.js";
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

export const ENTITY_VISIBILITIES: readonly [EntityVisibility, EntityVisibility] = Object.freeze(["public", "private"] as const);

const RESERVED_SEGMENTS: readonly string[] = Object.freeze([
  "constructor",
  "prototype",
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
  "private",
  "modules",
]);

export const isModuleIdCore = (value: string): boolean =>
  !RESERVED_SEGMENTS.includes(value) &&
  value.split("_").every((part, index) => (index === 0 ? /^[a-z][a-z0-9]*$/.test(part) : /^[a-z0-9]+$/.test(part)));

export function isModuleIdQualifiedCore(entityId: string, moduleId?: string): boolean {
  const parts = entityId.split("__");
  if (parts.length !== 2) return false;
  const namespace = parts[0];
  const local = parts[1];
  if (namespace === undefined || local === undefined) return false;
  if (!isModuleIdCore(namespace) || !isModuleIdCore(local)) return false;
  return moduleId === undefined || (isModuleIdCore(moduleId) && namespace === moduleId);
}

export function assertModulePrefixCore(moduleId: string, entityId: string): string {
  if (!isModuleIdQualifiedCore(entityId, moduleId))
    contractFail(`entity id ${JSON.stringify(entityId)} must be qualified as ${JSON.stringify(`${moduleId}__<local>`)}`);
  return entityId;
}

export interface PrivateModuleTargetInput {
  readonly target_module?: string | undefined;
  readonly visibility?: EntityVisibility | undefined;
  readonly caller_module?: string | undefined;
}

export function isPrivateModuleTargetCore(input: PrivateModuleTargetInput): boolean {
  if (input.visibility !== "private") return false;
  return !(input.caller_module !== undefined && input.caller_module === input.target_module);
}

export const MODULE_SOURCE_DIRS: readonly string[] = Object.freeze(["cells", "views", "resources", "lib", "scenarios"]);

export const isModuleSourcePath = (path: string): boolean => {
  const segments = path.split("/");
  const head = segments[2];
  if (head !== undefined && MODULE_SOURCE_DIRS.includes(head)) return segments.length > 3;
  return head === "contracts" && segments[3] === "views" && segments.length > 4;
};

export const isSnakeNameCore = (name: string): boolean => isModuleIdCore(name) || isModuleIdQualifiedCore(name);

export const qualifiedModuleOfCore = (entityId: string): string | undefined =>
  isModuleIdQualifiedCore(entityId) ? entityId.slice(0, entityId.indexOf("__")) : undefined;

export function qualifiedModuleOwnerCore(registry: RegistryJson | null, entityId: string): string | undefined {
  const namespace = qualifiedModuleOfCore(entityId);
  if (namespace === undefined) return undefined;
  return (registry?.modules ?? []).some((entry) => entry.id === namespace) ? namespace : undefined;
}
