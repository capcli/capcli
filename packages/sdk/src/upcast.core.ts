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
  decodeStruct,
} from "@capcli/protocol";
import type { MessageUpcastStep } from "./builder.phase.types.js";
import { assertPosIntCore, checkedSchemaValue, isFn } from "./fail.core.js";
import { isSchemaNodeCarrier } from "./schema.core.js";

export interface UpcastStep {
  readonly from_ver: number;
  readonly upcast: UpcastStepFn;
}

export const finalizeSteps = (steps: readonly UpcastStep[], label: string): readonly UpcastStep[] => {
  const seen = new Set<number>();
  for (const step of steps) {
    if (seen.has(step.from_ver)) return contractFail(`duplicate ${label} upcast from_ver ${step.from_ver}`);
    seen.add(step.from_ver);
  }
  return Object.freeze([...steps].sort((a, b) => a.from_ver - b.from_ver));
};

export const runUpcastChain = (steps: readonly UpcastStep[], schemaVer: number, fromVer: number, value: JcsValue): JcsValue => {
  if (!Number.isInteger(fromVer) || fromVer < 1 || fromVer > schemaVer)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `invalid upcast from_ver ${fromVer} for schema_ver ${schemaVer}`,
      culprit: "caller",
      measured: fromVer,
      ceiling: schemaVer,
    });
  return steps.reduce((curr, step) => (step.from_ver >= fromVer ? step.upcast(curr) : curr), assertStrictJcs(value));
};

export const makeUpcastFrom =
  (
    prevSteps: readonly UpcastStep[] = [],
  ): (<TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue) => MessageUpcastStep) =>
  <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue): MessageUpcastStep => {
    assertPosIntCore(fromVer, "upcast from_ver");
    if (!isSchemaNodeCarrier(schema) || !isFn(fn)) return contractFail("upcast requires SchemaDef and function");
    const upcast: UpcastStepFn = (value) => assertStrictJcs(fn(checkedSchemaValue(schema, value, "upcast input")));
    const steps = Object.freeze([...prevSteps, { from_ver: fromVer, upcast }]);
    return Object.freeze({ from_ver: fromVer, schema: { node: schema.node }, upcast, steps, from: makeUpcastFrom(steps) });
  };

const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
  const input = decodeStruct(
    raw,
    {
      kind: { kind: "enum", values: ["state", "signal"] },
      from_ver: { kind: "int", min: 1 },
      to_ver: { kind: "int", min: 1 },
      message: { kind: "string", optional: true },
      value: { kind: "jcs" },
    },
    { label: "upcast input" },
  );
  if (input.to_ver < input.from_ver) return contractFail("upcast to_ver < from_ver");
  if (input.kind === "signal" && (input.message === undefined || input.message.length === 0))
    return contractFail("signal upcast requires message");
  return input;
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
