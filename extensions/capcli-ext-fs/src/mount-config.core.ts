import { DiagCode, hasOwn } from "@capcli/protocol";
import type { JcsValue } from "@capcli/protocol";
import type { BundleCellSchema, BundleSchema } from "@capcli/protocol";
import { FsDiagError } from "./errno.core.js";
import { isSnakeName } from "./schema.core.js";

export type MountMode = "ro" | "rw";
export type MountFormat = "json" | "yaml";
export type MapperResult = readonly [string, JcsValue];
export type CreateMapper = string | ((doc: JcsValue) => MapperResult);
export type UpdateMapper = string | ((prev: JcsValue, next: JcsValue) => MapperResult);
export type DeleteMapper = string | ((prev: JcsValue) => MapperResult);
export type CellMapper = CreateMapper | UpdateMapper | DeleteMapper;

export interface CellMountConfig {
  readonly mode: MountMode;
  readonly format?: MountFormat | undefined;
  readonly create?: CreateMapper | undefined;
  readonly update?: UpdateMapper | undefined;
  readonly delete?: DeleteMapper | undefined;
  readonly partial?: boolean | undefined;
  readonly recreate?: boolean | undefined;
}

export type MountConfig = Readonly<Record<string, CellMountConfig>>;

export const isRwMount = (mounts: MountConfig, cell_type: string | undefined): boolean =>
  cell_type !== undefined && hasOwn(mounts, cell_type) && mounts[cell_type]?.mode === "rw";

type MapperOp = "create" | "update" | "delete";

const MAPPER_OPS: readonly MapperOp[] = ["create", "update", "delete"];

export const cellHasSecret = (schema: BundleSchema, cell_type: string): boolean => {
  const cell = hasOwn(schema.cells, cell_type) ? schema.cells[cell_type] : undefined;
  if (cell === undefined) return false;
  return Object.values(cell.field_classes).some((fieldClass) => fieldClass === "secret");
};

const mapperMessage = (mapper: CellMapper | undefined): string | undefined => (typeof mapper === "string" ? mapper : undefined);

function failMount(detail: string): never {
  throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, detail);
}

function validateCellShape(cell_type: string, cellConfig: CellMountConfig): void {
  if (!isSnakeName(cell_type)) failMount(`mount config cell ${JSON.stringify(cell_type)} must be snake_case and not a reserved name`);
  if (cellConfig.mode !== "ro" && cellConfig.mode !== "rw")
    failMount(`mount config for ${cell_type} has unknown mode ${JSON.stringify(cellConfig.mode)}`);
  if (cellConfig.format !== undefined && cellConfig.format !== "json" && cellConfig.format !== "yaml")
    failMount(`mount config for ${cell_type} has unknown format ${JSON.stringify(cellConfig.format)}`);
}

function validateMapperMessages(cell_type: string, cellConfig: CellMountConfig, cell: BundleCellSchema): void {
  for (const op of MAPPER_OPS) {
    const message = mapperMessage(cellConfig[op]);
    if (message !== undefined && !isSnakeName(message))
      failMount(`mount config ${cell_type}.${op} mapper ${JSON.stringify(message)} must be snake_case and not a reserved name`);
    if (message !== undefined && !hasOwn(cell.messages, message))
      failMount(
        `mount config ${cell_type}.${op} mapper names message ${JSON.stringify(message)} absent from bundle.schema messages: ${Object.keys(cell.messages).sort().join(", ") || "none"}`,
      );
  }
}

function validateRwCell(cell_type: string, cellConfig: CellMountConfig, schema: BundleSchema): void {
  const cell = hasOwn(schema.cells, cell_type) ? schema.cells[cell_type] : undefined;
  if (cell === undefined) failMount(`mount config names rw cell ${JSON.stringify(cell_type)} absent from bundle.schema for this permit`);
  if (cellHasSecret(schema, cell_type) && cellConfig.partial !== true)
    failMount(
      `rw cell ${cell_type} holds secret fields stripped from the mount projection; set partial: true with a patch update mapper, never full-state overwrite`,
    );
  validateMapperMessages(cell_type, cellConfig, cell);
}

export function validateMountConfig(config: MountConfig, schema: BundleSchema | null): void {
  for (const [cell_type, cellConfig] of Object.entries(config)) {
    validateCellShape(cell_type, cellConfig);
    if (schema === null) continue;
    if (!hasOwn(schema.cells, cell_type))
      failMount(`mount config names cell ${JSON.stringify(cell_type)} absent from bundle.schema for this permit`);
    if (cellConfig.mode === "rw") validateRwCell(cell_type, cellConfig, schema);
  }
}

export function resolveMapper(mapper: CellMapper, op: MapperOp, prev: JcsValue | null, next: JcsValue | null): MapperResult {
  if (typeof mapper === "string") return [mapper, next ?? {}];
  return op === "create" ? mapper(next, next) : mapper(prev, next);
}
