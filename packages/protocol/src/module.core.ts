import type { EntityVisibility, ModuleFields } from "./cell.types.js";
import { type DecodeFail, optEnum, optStr } from "./decode.core.js";
import { contractFail } from "./diagnostics.core.js";
import type { JcsObject } from "./wire.types.js";

export const ENTITY_VISIBILITIES: readonly [EntityVisibility, EntityVisibility] = Object.freeze(["public", "private"] as const);

const RESERVED_SEGMENTS: readonly string[] = Object.freeze([
  "constructor",
  "prototype",
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
  "private",
  "modules",
]);

const isSegmentCore = (value: string): boolean =>
  !RESERVED_SEGMENTS.includes(value) &&
  value.split("_").every((part, index) => (index === 0 ? /^[a-z][a-z0-9]*$/.test(part) : /^[a-z0-9]+$/.test(part)));

export function isModuleIdCore(value: string): boolean {
  return isSegmentCore(value);
}

export function isModuleIdQualifiedCore(entityId: string, moduleId?: string): boolean {
  const parts = entityId.split("__");
  if (parts.length !== 2) return false;
  const namespace = parts[0];
  const local = parts[1];
  if (namespace === undefined || local === undefined) return false;
  if (!isSegmentCore(namespace) || !isSegmentCore(local)) return false;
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

export const MODULE_FIELD_SPEC: {
  readonly module: { readonly kind: "string"; readonly optional: true; readonly non_empty: true };
  readonly visibility: { readonly kind: "enum"; readonly optional: true; readonly values: typeof ENTITY_VISIBILITIES };
} = {
  module: { kind: "string", optional: true, non_empty: true },
  visibility: { kind: "enum", optional: true, values: ENTITY_VISIBILITIES },
};

export function decodeModuleFieldsOfCore(fields: ModuleFields, entityId: string, label: string): ModuleFields {
  return decodeModuleFieldsCore(
    {
      ...(fields.module !== undefined ? { module: fields.module } : {}),
      ...(fields.visibility !== undefined ? { visibility: fields.visibility } : {}),
    },
    entityId,
    label,
  );
}

export function decodeModuleFieldsCore(raw: JcsObject, entityId: string, label: string, fail?: DecodeFail): ModuleFields {
  const failWith: DecodeFail = fail ?? ((message: string): never => contractFail(message));
  const moduleId = optStr(raw, "module", { label: `${label} module`, nonEmpty: true, fail: failWith });
  const visibility = optEnum(raw, "visibility", ENTITY_VISIBILITIES, { label: `${label} visibility`, fail: failWith });
  if (moduleId === undefined && visibility === undefined) return {};
  if (moduleId === undefined) return failWith(`${label} visibility requires module`);
  if (visibility === undefined) return failWith(`${label} module requires visibility`);
  if (!isModuleIdCore(moduleId)) return failWith(`${label} module ${JSON.stringify(moduleId)} must be a module id`);
  if (!isModuleIdQualifiedCore(entityId, moduleId))
    return failWith(`${label} id ${JSON.stringify(entityId)} must be qualified as ${JSON.stringify(`${moduleId}__<local>`)}`);
  return { module: moduleId, visibility };
}
