import {
  type BuiltCellModule,
  DiagCode,
  type JcsValue,
  type SchemaDef,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  type UpcastStepFn,
  assertStrictJcs,
  contractFail,
  createCapcliError,
  optStr,
  reqEnum,
  reqNum,
  reqObjValue,
} from "@capcli/protocol";
import type { MessageUpcastStep } from "./builder.phase.types.js";
import { assertPosIntCore, checkedSchemaValue, isUnknownFn } from "./fail.core.js";
import { isSchemaNodeCarrier } from "./schema.core.js";

export interface UpcastStep {
  readonly fromVer: number;
  readonly upcast: UpcastStepFn;
}

export const finalizeSteps = (steps: readonly UpcastStep[], label: string): readonly UpcastStep[] => {
  const seen = new Set<number>();
  for (const step of steps) {
    if (seen.has(step.fromVer)) return contractFail(`duplicate ${label} upcast fromVer ${step.fromVer}`);
    seen.add(step.fromVer);
  }
  return Object.freeze([...steps].sort((a, b) => a.fromVer - b.fromVer));
};

export const runUpcastChain = (steps: readonly UpcastStep[], schemaVer: number, fromVer: number, value: JcsValue): JcsValue => {
  if (!Number.isInteger(fromVer) || fromVer < 1 || fromVer > schemaVer)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `invalid upcast fromVer ${fromVer} for schema_ver ${schemaVer}`,
      culprit: "caller",
      measured: fromVer,
      ceiling: schemaVer,
    });
  return steps.reduce((curr, step) => (step.fromVer >= fromVer ? step.upcast(curr) : curr), assertStrictJcs(value));
};

export const makeUpcastFrom =
  (
    prevSteps: readonly UpcastStep[] = [],
  ): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue) => MessageUpcastStep) =>
  <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue): MessageUpcastStep => {
    assertPosIntCore(fromVer, "upcast fromVer");
    if (!isSchemaNodeCarrier(schema) || !isUnknownFn(fn)) return contractFail("upcast requires SchemaDef and function");
    const upcast: UpcastStepFn = (value) => assertStrictJcs(fn(checkedSchemaValue(schema, value, "upcast input")));
    const steps = Object.freeze([...prevSteps, { fromVer, upcast }]);
    return Object.freeze({ fromVer, schema: { node: schema.node }, upcast, steps, from: makeUpcastFrom(steps) });
  };

const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
  const obj = reqObjValue(raw, "upcast input");
  const kind = reqEnum(obj, "kind", ["state", "signal"] as const, { fail: () => contractFail("upcast kind must be state or signal") });
  const fromVer = assertPosIntCore(reqNum(obj, "from_ver"), "from_ver");
  const toVer = assertPosIntCore(reqNum(obj, "to_ver"), "to_ver");
  if (toVer < fromVer) return contractFail("upcast to_ver < from_ver");
  const message = optStr(obj, "message");
  if (kind === "signal" && (message === undefined || message.length === 0)) return contractFail("signal upcast requires message");
  if (obj["value"] === undefined) return contractFail("upcast input missing value");
  return { kind, from_ver: fromVer, to_ver: toVer, value: obj["value"] ?? null, ...(message !== undefined ? { message } : {}) };
};

export function executeWorkerUpcastCore(cellModule: BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
  const input = parseUpcastInput(raw);
  if (input.to_ver !== cellModule.manifest.schema_ver)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `upcast to_ver ${input.to_ver} != schema_ver ${cellModule.manifest.schema_ver}`,
      culprit: "caller",
      measured: input.to_ver,
      ceiling: cellModule.manifest.schema_ver,
    });
  if (input.from_ver === input.to_ver) return { value: assertStrictJcs(input.value) };
  if (input.kind === "state")
    return { value: assertStrictJcs(cellModule.upcastState ? cellModule.upcastState(input.from_ver, input.value) : input.value) };
  return {
    value: assertStrictJcs(
      cellModule.upcastSignal ? cellModule.upcastSignal(input.message ?? "", input.from_ver, input.value) : input.value,
    ),
  };
}
