import { type JcsValue, type UpcastInputEnvelope, type UpcastOutputEnvelope, type UpcastStepFn, createCapcliError } from "@capcli/protocol";
import type { SchemaDef } from "@capcli/protocol";
import type { MessageUpcastStep } from "./builder.phase.types.js";
import { fail, optStr, reqNum, reqObj } from "./cell-runtime.core.js";
import { assertStrictJcsCore } from "./jcs.core.js";
import { assertPosIntCore } from "./schema.core.js";

type HandlerFn = (input: never) => unknown;

export interface UpcastStep {
  readonly fromVer: number;
  readonly upcast: UpcastStepFn;
}

export const finalizeSteps = (steps: readonly UpcastStep[], label: string): readonly UpcastStep[] => {
  const seen = new Set<number>();
  for (const step of steps) {
    if (seen.has(step.fromVer)) return fail(`duplicate ${label} upcast fromVer ${step.fromVer}`);
    seen.add(step.fromVer);
  }
  return Object.freeze([...steps].sort((a, b) => a.fromVer - b.fromVer));
};

export const runUpcastChain = (steps: readonly UpcastStep[], schemaVer: number, fromVer: number, value: JcsValue): JcsValue => {
  if (!Number.isInteger(fromVer) || fromVer < 1 || fromVer > schemaVer)
    throw createCapcliError(
      "E_SCHEMA_DRIFT",
      `invalid upcast fromVer ${fromVer} for schema_ver ${schemaVer}`,
      "caller",
      fromVer,
      schemaVer,
    );
  return steps.reduce((curr, step) => (step.fromVer >= fromVer ? step.upcast(curr) : curr), assertStrictJcsCore(value));
};

export const makeUpcastFrom = (
  steps: UpcastStep[],
): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: HandlerFn) => MessageUpcastStep) => {
  const from = <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: HandlerFn): MessageUpcastStep => {
    assertPosIntCore(fromVer, "upcast fromVer");
    if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
    const upcast: UpcastStepFn = (value) => assertStrictJcsCore(Reflect.apply(fn, undefined, [value]));
    steps.push({ fromVer, upcast });
    return Object.freeze({ fromVer, schema: { node: schema.node }, upcast, from });
  };
  return from;
};

export const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
  const obj = reqObj(raw, "upcast input");
  const kind = obj["kind"];
  if (kind !== "state" && kind !== "signal") return fail("upcast kind must be state or signal");
  const fromVer = assertPosIntCore(reqNum(obj, "from_ver", "upcast"), "from_ver");
  const toVer = assertPosIntCore(reqNum(obj, "to_ver", "upcast"), "to_ver");
  if (toVer < fromVer) return fail("upcast to_ver < from_ver");
  const message = optStr(obj, "message", "upcast");
  if (kind === "signal" && (message === undefined || message.length === 0)) return fail("signal upcast requires message");
  if (obj["value"] === undefined) return fail("upcast input missing value");
  return { kind, from_ver: fromVer, to_ver: toVer, value: obj["value"] ?? null, ...(message !== undefined ? { message } : {}) };
};

export function executeWorkerUpcastCore(cellModule: import("@capcli/protocol").BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
  const input = parseUpcastInput(raw);
  if (input.to_ver !== cellModule.manifest.schema_ver)
    throw createCapcliError(
      "E_SCHEMA_DRIFT",
      `upcast to_ver ${input.to_ver} != schema_ver ${cellModule.manifest.schema_ver}`,
      "caller",
      input.to_ver,
      cellModule.manifest.schema_ver,
    );
  if (input.from_ver === input.to_ver) return { value: assertStrictJcsCore(input.value) };
  if (input.kind === "state")
    return { value: assertStrictJcsCore(cellModule.upcastState ? cellModule.upcastState(input.from_ver, input.value) : input.value) };
  return {
    value: assertStrictJcsCore(
      cellModule.upcastSignal ? cellModule.upcastSignal(input.message ?? "", input.from_ver, input.value) : input.value,
    ),
  };
}
