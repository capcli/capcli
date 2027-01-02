import {
  EFFECT_KINDS,
  type Effect,
  type JcsValue,
  type SchemaDef,
  assertEntityId,
  contractFail,
  hasOwn,
  isArrayOf,
  isPlainRecord,
  pickOneOf,
  propertyValueCore,
  validateSchemaNode,
} from "@capcli/protocol";

export type PhasedNext<TState> = <TBuilder>(patch: Partial<TState>) => TBuilder;

const isPhasedBuilder = <TMethods extends Record<keyof TMethods, unknown>, TBuilder>(
  builder: TMethods,
  keys: readonly string[],
): builder is TMethods & TBuilder => keys.every((key) => typeof Reflect.get(builder, key) === "function");

export function makePhasedBuilder<TState, TMethods extends Record<keyof TMethods, unknown>, TBuilder>(
  state: TState,
  methods: (state: TState, next: PhasedNext<TState>) => TMethods,
  keys: readonly string[],
  label: string,
  decorate?: (builder: TMethods, state: TState) => void,
): TBuilder {
  const next = <TNext>(patch: Partial<TState>): TNext =>
    makePhasedBuilder<TState, TMethods, TNext>({ ...state, ...patch }, methods, keys, label, decorate);
  const builder = methods(state, next);
  if (!isPhasedBuilder<TMethods, TBuilder>(builder, keys)) return contractFail(`${label} builder shape corrupt`);
  decorate?.(builder, state);
  return Object.freeze(builder);
}

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : contractFail(`${label} must be non-empty`);
export const assertSafeEntityIdCore = (value: string, label: string): string => assertEntityId(assertNonEmptyCore(value, label), label);
export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : contractFail(`${label} must be a positive integer`);
type UnknownFn = (...args: readonly unknown[]) => unknown;
export const isFn = <T = UnknownFn>(value: unknown): value is T => typeof value === "function";
export const once = <T>(curr: T | undefined, label: string, next: T): T =>
  curr === undefined ? next : contractFail(`${label} already configured`);
export const strictStringArray = (values: readonly string[], label: string): readonly string[] => {
  const out: string[] = [];
  for (const item of values) {
    if (item.length === 0) return contractFail(`${label} must be an array of non-empty strings`);
    if (out.includes(item)) return contractFail(`${label} must not contain duplicates`);
    out.push(item);
  }
  return Object.freeze(out);
};
const isSchemaValue = <TValue>(_value: JcsValue, errs: readonly string[]): _value is TValue & JcsValue => errs.length === 0;
export const checkedSchemaValue = <TValue>(schema: SchemaDef<TValue>, value: JcsValue, label: string): TValue & JcsValue => {
  const errs = validateSchemaNode(schema.node, value);
  return isSchemaValue<TValue>(value, errs) ? value : contractFail(`${label} does not match its schema: ${errs.join("; ")}`);
};
const isEffect = (item: unknown): item is Effect => {
  if (!isPlainRecord(item) || !hasOwn(item, "kind")) return false;
  const kind = item["kind"];
  return typeof kind === "string" && pickOneOf(EFFECT_KINDS, kind) !== undefined;
};
const expandEffect = (item: unknown): readonly Effect[] => {
  if (item === false || item === null || item === undefined) return [];
  if (isArrayOf(item)) return item.map((nested) => (isEffect(nested) ? nested : contractFail("invalid nested effect")));
  return isEffect(item) ? [item] : contractFail("invalid effect");
};
export function partitionedUpsert<TPayload extends TState, TState>(
  key: keyof TPayload & string,
): (args: {
  readonly payload: TPayload;
  readonly ctx: {
    readonly partition_key: string;
    readonly fail: (reason: string) => Effect;
    readonly mutate: (nextState: TState) => Effect;
  };
}) => readonly Effect[] {
  return ({ payload, ctx }) => (payload[key] !== ctx.partition_key ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })]);
}

export function flattenEffects(raw: unknown): readonly Effect[] {
  if (isArrayOf(raw)) return Object.freeze(raw.flatMap(expandEffect));
  if (typeof propertyValueCore(raw, "then") === "function") return contractFail("cell handlers must be synchronous and pure");
  return contractFail("cell handler must return EffectLike[]");
}
