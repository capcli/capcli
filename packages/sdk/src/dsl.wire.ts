import type { JcsObject, JcsValue } from "@capcli/protocol";
import type { EmptyViews, InitialCellPhase } from "./builder.phase.types";
import type { CellBuilder, SchemaDsl } from "./builder.types";
import { createCellBuilderCore } from "./cell.core";
import { hmacSha256HexAdapter, sha256HexAdapter } from "./crypto.adapter";
import { deriveTurnUuidCore } from "./hmac.core";
import { assertStrictJcsCore, canonicalizeEnvelopeCore, canonicalizeJcsCore, isJcsObjectValueCore, parseJcsCore } from "./jcs.core";
import type { ResourceBuilder, ScenarioBuilder } from "./resource-scenario.types";
import { createResourceBuilderCore } from "./resource.core";
import { createScenarioBuilderCore } from "./scenario.core";
import { createSchemaCompositeCore, createSchemaNodeCore } from "./schema.core";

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

export function cell<const TId extends string>(
  id: TId,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> {
  return createCellBuilderCore(id, sha256HexAdapter);
}

export function resource(id: string): ResourceBuilder {
  return createResourceBuilderCore(id);
}

export function scenario(id: string): ScenarioBuilder {
  return createScenarioBuilderCore(id);
}

export function canonicalizeJcs(value: JcsValue): string {
  return canonicalizeJcsCore(value);
}

export function parseJcs(raw: string): JcsValue {
  return parseJcsCore(raw);
}

export function assertStrictJcs(value: JcsValue | object): JcsValue {
  return assertStrictJcsCore(value);
}

export function canonicalizeEnvelope(value: object): string {
  return canonicalizeEnvelopeCore(value);
}

export function sha256Hex(data: string): string {
  return sha256HexAdapter(data);
}

export function hmacSha256Hex(key: string, message: string): string {
  return hmacSha256HexAdapter(key, message);
}

export function deriveTurnUuid(permitId: string, signalId: string, opSeq: number): string {
  return deriveTurnUuidCore(permitId, signalId, opSeq, sha256HexAdapter);
}

export function isJcsObject(value: JcsValue | undefined | null): value is JcsObject {
  return isJcsObjectValueCore(value);
}
