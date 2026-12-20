import {
  type CellMessageManifest,
  type CellSubscribeManifest,
  FROZEN_LIMITS,
  type SchemaDef,
  type TransitionPair,
  assertStrictJcs,
} from "@capcli/protocol";
import type { CellBuildPhase, EmptyViews, InitialCellPhase, MessageUpcastStep } from "./builder.phase.types.js";
import type { CellBuilder, CellLimitsInput, CellModeOptions, StateConfigBuilder } from "./builder.types.js";
import {
  type CellState,
  type StateCfg,
  type StateCfgStore,
  buildCellModule,
  normalizeFixture,
  normalizeIndex,
  normalizeLifecycle,
  normalizeLimits,
  normalizePrefetch,
  normalizeTransitions,
} from "./cell-normalize.core.js";
import type { HandlerFnT, TurnRuntimeSink } from "./cell-runtime.core.js";
import { flattenEffects } from "./effects.core.js";
import { immutablePropCore } from "./resource.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail, once } from "./schema.core.js";
import { type UpcastStep, finalizeSteps, makeUpcastFrom } from "./upcast.core.js";

const EMPTY_CELL: CellState = {
  retired: false,
  limits: Object.freeze({}),
  rights: Object.freeze([]),
  lifecycle: Object.freeze({ mode: "permanent" }),
  hasState: false,
  stateSchema: null,
  indexes: Object.freeze([]),
  stateUpcasts: Object.freeze([]),
  signalUpcasts: new Map(),
  subHandlers: new Map(),
};

const makeStateBuilder = <TState>(cfg: StateCfg, cfgStore: StateCfgStore): StateConfigBuilder<TState> => {
  const obj: StateConfigBuilder<TState> = Object.freeze({
    index: (fields: string | readonly string[]) =>
      makeStateBuilder<TState>({ ...cfg, indexes: Object.freeze([...cfg.indexes, normalizeIndex(fields)]) }, cfgStore),
    upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
      assertPosIntCore(fromVer, "state upcast fromVer");
      if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
      return makeStateBuilder<TState>(
        {
          ...cfg,
          upcasts: Object.freeze([...cfg.upcasts, { fromVer, upcast: (v) => assertStrictJcs(Reflect.apply(fn, undefined, [v])) }]),
        },
        cfgStore,
      );
    },
  });
  cfgStore.set(obj, cfg);
  return obj;
};

interface MessageInput {
  readonly schema: SchemaDef;
  readonly prefetch?: object;
  readonly requireClean?: boolean;
  readonly requireRight?: string;
  readonly transitions?: readonly TransitionPair[];
  readonly upcast?: HandlerFnT;
}

const collectSignalUpcasts = (label: string, upcast: HandlerFnT): readonly UpcastStep[] => {
  const finalStep: MessageUpcastStep = Reflect.apply(upcast, undefined, [Object.freeze({ from: makeUpcastFrom([]) })]);
  return finalizeSteps(finalStep.steps ?? [{ fromVer: finalStep.fromVer, upcast: finalStep.upcast }], label);
};

const buildMessages = (id: string, msgs: Readonly<Record<string, MessageInput>>) => {
  const entries = Object.entries(msgs);
  if (entries.length === 0) return fail("messages must be non-empty");
  const signalUpcasts = new Map<string, readonly UpcastStep[]>();
  const msgEntries: (readonly [string, CellMessageManifest])[] = [];
  for (const [name, spec] of entries) {
    assertSafeEntityIdCore(name, "message name");
    if (!spec?.schema?.node) return fail(`message ${id}.${name} missing schema`);
    if (spec.upcast !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, spec.upcast));
    const transitions = normalizeTransitions(spec.transitions, `${id}.${name}`);
    msgEntries.push([
      name,
      Object.freeze({
        schema: spec.schema.node,
        require_clean: spec.requireClean === true,
        ...(spec.prefetch !== undefined ? { prefetch: normalizePrefetch(spec.prefetch, `${id}.${name}`) } : {}),
        ...(spec.requireRight !== undefined ? { require_right: assertNonEmptyCore(spec.requireRight, `${id}.${name}.requireRight`) } : {}),
        ...(transitions !== undefined ? { transitions } : {}),
      }),
    ]);
  }
  return { messages: Object.freeze(Object.fromEntries(msgEntries)), signalUpcasts };
};

interface SubscribeInput {
  readonly schema: SchemaDef;
  readonly requireClean?: boolean;
  readonly transitions?: readonly TransitionPair[];
  readonly handle: HandlerFnT;
}

const buildSubscribes = (subs: Readonly<Record<string, SubscribeInput>>) => {
  const entries = Object.entries(subs);
  if (entries.length === 0) return fail("subscribes must be non-empty");
  const subHandlers = new Map<string, HandlerFnT>();
  const subEntries: (readonly [string, CellSubscribeManifest])[] = [];
  for (const [topic, spec] of entries) {
    if (!topic.startsWith("topic.") || topic.length <= 6) return fail(`invalid topic ${topic}`);
    if (!spec?.schema?.node || typeof spec.handle !== "function") return fail(`invalid subscribe spec ${topic}`);
    subHandlers.set(topic, spec.handle);
    const transitions = normalizeTransitions(spec.transitions, topic);
    subEntries.push([
      topic,
      Object.freeze({
        schema: spec.schema.node,
        require_clean: spec.requireClean === true,
        ...(transitions !== undefined ? { transitions } : {}),
      }),
    ]);
  }
  return { subscribes: Object.freeze(Object.fromEntries(subEntries)), subHandlers };
};

const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
  id: string,
  state: CellState,
  sha256: (data: string) => string,
  cfgStore: StateCfgStore,
  createSink: () => TurnRuntimeSink,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, TPhase> => {
  const next = (patch: Partial<CellState>) => makeBuilder(id, { ...state, ...patch }, sha256, cfgStore, createSink);
  return Object.create(null, {
    doc: immutablePropCore((text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, "cell doc")) })),
    summary: immutablePropCore((text: string) => {
      const clean = assertNonEmptyCore(text, "cell summary");
      return clean.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS
        ? next({ summary: clean })
        : fail(`cell summary exceeds ${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
    }),
    supersedes: immutablePropCore((cellId: string) => next({ supersedes: assertSafeEntityIdCore(cellId, "supersedes cellId") })),
    retired: immutablePropCore(() => next({ retired: true })),
    limits: immutablePropCore((limits: CellLimitsInput) => next({ limits: normalizeLimits(limits) })),
    rights: immutablePropCore((rights: readonly string[]) =>
      next({ rights: Object.freeze([...new Set(rights.map((r) => assertNonEmptyCore(r, "right")))]) }),
    ),
    partitioned: immutablePropCore((partitionBy: string, opts?: CellModeOptions) =>
      next({
        concurrency: once(
          state.concurrency,
          "mode",
          Object.freeze({ mode: "partitioned", partition_by: assertSafeEntityIdCore(partitionBy, "partitionBy") }),
        ),
        lifecycle: normalizeLifecycle(opts),
      }),
    ),
    stateless: immutablePropCore(() =>
      next({
        concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "stateless" })),
        lifecycle: Object.freeze({ mode: "permanent" }),
        hasState: true,
        stateSchema: null,
      }),
    ),
    singleton: immutablePropCore((opts?: CellModeOptions) =>
      next({ concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "singleton" })), lifecycle: normalizeLifecycle(opts) }),
    ),
    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFnT) => {
      if (state.concurrency === undefined) return fail("call mode before .state()");
      if (state.hasState) return fail("state already configured");
      if (!schema?.node) return fail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) }, cfgStore);
      const returned = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
      if (typeof returned !== "object" || returned === null) return fail("invalid StateConfigBuilder returned");
      const cfg = cfgStore.get(returned);
      if (cfg === undefined) return fail("invalid StateConfigBuilder returned");
      return next({ hasState: true, stateSchema: schema.node, indexes: cfg.indexes, stateUpcasts: cfg.upcasts });
    }),
    prefetch: immutablePropCore((views: object) =>
      state.hasState ? next({ prefetch: normalizePrefetch(views, id) }) : fail("call .state() before .prefetch()"),
    ),
    messages: immutablePropCore((msgs: Readonly<Record<string, MessageInput>>) => {
      if (!state.hasState) return fail("call .state() before .messages()");
      if (state.messages !== undefined) return fail("messages already configured");
      return next(buildMessages(id, msgs));
    }),
    handlers: immutablePropCore((handlers: Readonly<Record<string, HandlerFnT>>) => {
      if (state.messages === undefined) return fail("call .messages() before .handlers()");
      if (state.handlers !== undefined) return fail("handlers already configured");
      const msgKeys = Object.keys(state.messages);
      const map = new Map<string, HandlerFnT>(
        Object.entries(handlers).map(([k, v]): readonly [string, HandlerFnT] =>
          typeof v === "function" ? [k, v] : fail(`handler ${id}.${k} must be function`),
        ),
      );
      if (map.size !== msgKeys.length || msgKeys.some((k) => !map.has(k))) return fail(`handlers on ${id} must match messages exactly`);
      return next({ handlers: map });
    }),
    subscribes: immutablePropCore((subs: Readonly<Record<string, SubscribeInput>>) => {
      if (!state.hasState) return fail("call .state() before .subscribes()");
      if (state.subscribes !== undefined) return fail("subscribes already configured");
      return next(buildSubscribes(subs));
    }),
    fixtures: immutablePropCore((fn: HandlerFnT) => {
      if (!state.hasState) return fail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return fail("fixtures already configured");
      const rawList = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
      if (!Array.isArray(rawList)) return fail("fixtures callback must return array");
      return next({ fixtures: Object.freeze(rawList.map(normalizeFixture)) });
    }),
    build: immutablePropCore(() => buildCellModule(id, state, sha256, createSink)),
  });
};

export const createCellBuilderCore = <const TId extends string>(
  id: TId,
  sha256: (data: string) => string,
  cfgStore: StateCfgStore,
  createSink: () => TurnRuntimeSink,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> =>
  makeBuilder<TId, InitialCellPhase>(assertSafeEntityIdCore(id, "cell id"), EMPTY_CELL, sha256, cfgStore, createSink);

export { flattenEffects };
