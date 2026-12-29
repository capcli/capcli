import { DiagCode, isArrayOf, pickOneOf } from "@capcli/protocol";
import { FsTransportError } from "./transport.core.js";

type DecodeFail = (path: string, detail: string) => never;

type ReqFn<Value> = (value: unknown, path: string) => Value;

interface Decoder {
  readonly fail: DecodeFail;
  readonly isRecord: (value: unknown) => value is Record<string, unknown>;
  readonly reqRecord: ReqFn<Record<string, unknown>>;
  readonly reqString: ReqFn<string>;
  readonly reqBool: ReqFn<boolean>;
  readonly reqInt: ReqFn<number>;
  readonly reqScalar: ReqFn<string | number | boolean>;
  readonly closedKeys: (value: Record<string, unknown>, allowed: readonly string[], path: string) => void;
  readonly arrayOf: <Item>(value: unknown, path: string, item: ReqFn<Item>) => readonly Item[];
  readonly optArrayOf: <Item>(value: unknown, path: string, item: ReqFn<Item>) => readonly Item[] | undefined;
  readonly pickOf: <Choice extends string>(choices: readonly Choice[], value: unknown, path: string, detail: string) => Choice;
}

export function makeDecoder(format: (path: string, detail: string) => string): Decoder {
  const fail: DecodeFail = (path, detail) => {
    throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, format(path, detail));
  };
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !isArrayOf<unknown>(value);
  const arrayOf = <Item>(value: unknown, path: string, item: (value: unknown, path: string) => Item): readonly Item[] => {
    if (!isArrayOf<unknown>(value)) return fail(path, "expected array");
    return value.map((entry, index) => item(entry, `${path}[${index}]`));
  };
  return {
    fail,
    isRecord,
    reqRecord: (value, path) => (isRecord(value) ? value : fail(path, "expected object")),
    reqString: (value, path) => (typeof value === "string" && value.length > 0 ? value : fail(path, "expected non-empty string")),
    reqBool: (value, path) => (typeof value === "boolean" ? value : fail(path, "expected boolean")),
    reqInt: (value, path) =>
      typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fail(path, "expected non-negative integer"),
    reqScalar: (value, path) =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? value
        : fail(path, "expected string, number, or boolean"),
    closedKeys: (value, allowed, path) => {
      for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(path, `unknown key ${JSON.stringify(key)}`);
    },
    arrayOf,
    optArrayOf: (value, path, item) => (value === undefined ? undefined : arrayOf(value, path, item)),
    pickOf: (choices, value, path, detail) => {
      const picked = typeof value === "string" ? pickOneOf(choices, value) : undefined;
      return picked ?? fail(path, detail);
    },
  };
}
