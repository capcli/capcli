import { sha256HexPure } from "@capcli/protocol";
import type { EmptyViews, InitialCellPhase } from "./builder.phase.types.js";
import type { CellBuilder, SchemaDsl } from "./builder.types.js";
import { createCellBuilderCore } from "./cell-builder.core.js";
import type { TurnRuntimeSink } from "./cell-runtime.core.js";
import { createResourceBuilderCore } from "./resource.core.js";
import { createScenarioBuilderCore } from "./scenario.core.js";
import { createIntCore, createSchemaCompositeCore, createSchemaNodeCore } from "./schema.core.js";

export const s: SchemaDsl = {
  string: () => createSchemaNodeCore("string"),
  int: () => createSchemaNodeCore("int"),
  number: () => createSchemaNodeCore("number"),
  boolean: () => createSchemaNodeCore("boolean"),
  enum: (values) => createSchemaCompositeCore("enum", values),
  literal: (value) => createSchemaCompositeCore("literal", value),
  array: (items) => createSchemaCompositeCore("array", items),
  object: (shape) => createSchemaCompositeCore("object", shape),
  ref: (cellId) => createSchemaCompositeCore("ref", cellId),
  ioReply: (resourceId, op) => createSchemaCompositeCore("io_reply", { resource: resourceId, op }),
  optional: (inner) => createSchemaCompositeCore("optional", inner),
  nullable: (inner) => createSchemaCompositeCore("nullable", inner),
};

const createTurnSink = (): TurnRuntimeSink => {
  const logs: string[] = [];
  let seq = 0;
  return {
    nextSeq: () => seq++,
    log: (message) => void logs.push(message),
    readLogs: () => Object.freeze([...logs]),
  };
};

export const int: typeof createIntCore = createIntCore;

export function cell<const TId extends string>(
  id: TId,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
  return createCellBuilderCore(id, sha256HexPure, createTurnSink);
}

export const resource: typeof createResourceBuilderCore = createResourceBuilderCore;

export const scenario: typeof createScenarioBuilderCore = createScenarioBuilderCore;
