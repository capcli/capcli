import { type JcsValue, type SchemaDef, assertEntityId, contractFail, validateSchemaNode } from "@capcli/protocol";

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : contractFail(`${label} must be non-empty`);

export const assertSafeEntityIdCore = (value: string, label: string): string => assertEntityId(assertNonEmptyCore(value, label), label);

export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : contractFail(`${label} must be a positive integer`);

type UnknownFn = (...args: readonly unknown[]) => unknown;

export const isUnknownFn = (value: unknown): value is UnknownFn => typeof value === "function";

const isSchemaValue = <TValue>(_value: JcsValue, errs: readonly string[]): _value is TValue & JcsValue => errs.length === 0;

export const checkedSchemaValue = <TValue>(schema: SchemaDef<TValue>, value: JcsValue, label: string): TValue & JcsValue => {
  const errs = validateSchemaNode(schema.node, value);
  return isSchemaValue<TValue>(value, errs) ? value : contractFail(`${label} does not match its schema: ${errs.join("; ")}`);
};
