import type { EmptyViews, InitialCellPhase } from "./builder.phase.types.js";
import type { CellBuilder, SchemaDsl } from "./builder.types.js";
import { createCellBuilderCore } from "./cell-builder.core.js";
import type { StateCfg, StateCfgStore } from "./cell-normalize.core.js";
import type { TurnRuntimeSink } from "./cell-runtime.core.js";
import { sha256HexAdapter } from "./crypto.adapter.js";
import type { ResourceBuilder, ScenarioBuilder } from "./resource-scenario.types.js";
import { createResourceBuilderCore } from "./resource.core.js";
import { createScenarioBuilderCore } from "./scenario.core.js";
import { createSchemaCompositeCore, createSchemaNodeCore } from "./schema.core.js";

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

const createStateCfgStore = (): StateCfgStore => {
  const map = new WeakMap<object, StateCfg>();
  return { get: (obj) => map.get(obj), set: (obj, cfg) => void map.set(obj, cfg) };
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

export function cell<const TId extends string>(
  id: TId,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
  return createCellBuilderCore(id, sha256HexAdapter, createStateCfgStore(), createTurnSink);
}

export function resource(id: string): ResourceBuilder {
  return createResourceBuilderCore(id);
}

export function scenario(id: string): ScenarioBuilder {
  return createScenarioBuilderCore(id);
}
