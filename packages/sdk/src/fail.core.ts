import { DiagCode, type JcsValue, type SchemaDef, assertEntityId, createCapcliError, validateSchemaNode } from "@capcli/protocol";

/**
 * SDK-local contract failure: every DSL misuse is one typed domain error.
 * This module also owns the SDK's `unknown`-narrowing guards, so builder
 * inputs are validated explicitly instead of smuggled past the checker
 * with `never`/`object` function types or reflection helpers.
 */
export const fail = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg });
};

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : fail(`${label} must be non-empty`);

export const assertSafeEntityIdCore = (value: string, label: string): string => assertEntityId(assertNonEmptyCore(value, label), label);

export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : fail(`${label} must be a positive integer`);

/** A non-array object viewed as string-keyed unknowns, for explicit narrowing. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A caller-supplied callback whose precise signature the DSL already checked at its typed surface. */
type UnknownFn = (...args: readonly unknown[]) => unknown;

export const isUnknownFn = (value: unknown): value is UnknownFn => typeof value === "function";

const isSchemaValue = <TValue>(_value: JcsValue, errs: readonly string[]): _value is TValue & JcsValue => errs.length === 0;

/**
 * Narrow a wire value to a schema's inferred type by actually validating
 * it against the schema node; a mismatch is a contract violation, never
 * a cast. Upcast callbacks receive only values their schema accepts.
 */
export const checkedSchemaValue = <TValue>(schema: SchemaDef<TValue>, value: JcsValue, label: string): TValue & JcsValue => {
  const errs = validateSchemaNode(schema.node, value);
  return isSchemaValue<TValue>(value, errs) ? value : fail(`${label} does not match its schema: ${errs.join("; ")}`);
};
