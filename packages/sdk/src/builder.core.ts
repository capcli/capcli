import { contractFail } from "@capcli/protocol";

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
