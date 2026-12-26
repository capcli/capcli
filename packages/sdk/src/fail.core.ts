import { DiagCode, type JcsValue, type SchemaDef, assertEntityId, createCapcliError, validateSchemaNode } from "@capcli/protocol";

export const fail = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg });
};

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : fail(`${label} must be non-empty`);

export const assertSafeEntityIdCore = (value: string, label: string): string => assertEntityId(assertNonEmptyCore(value, label), label);

export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : fail(`${label} must be a positive integer`);

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type UnknownFn = (...args: readonly unknown[]) => unknown;

export const isUnknownFn = (value: unknown): value is UnknownFn => typeof value === "function";

const isSchemaValue = <TValue>(_value: JcsValue, errs: readonly string[]): _value is TValue & JcsValue => errs.length === 0;

export const checkedSchemaValue = <TValue>(schema: SchemaDef<TValue>, value: JcsValue, label: string): TValue & JcsValue => {
  const errs = validateSchemaNode(schema.node, value);
  return isSchemaValue<TValue>(value, errs) ? value : fail(`${label} does not match its schema: ${errs.join("; ")}`);
};
