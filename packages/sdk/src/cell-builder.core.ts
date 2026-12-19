import {
  type BuiltCellModule,
  type CellConcurrency,
  type CellFixtureTurn,
  type CellLifecycle,
  type CellLimits,
  type CellManifest,
  type CellMessageManifest,
  type CellSubscribeManifest,
  EFFECT_KINDS,
  type ExpectedEffectSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  ON_MAX_ATTEMPTS_MODES,
  type PrefetchBindingSpec,
  type SchemaDef,
  TAINT_VALUES,
  type TransitionPair,
} from "@capcli/protocol";
import type { CellBuildPhase, EmptyViews, InitialCellPhase } from "./builder.phase.types.js";
import type { CellModeOptions } from "./builder.types.js";
import type { CellBuilder, CellLimitsInput, StateConfigBuilder } from "./builder.types.js";
import { type HandlerFnT, buildHandle, fail, once, reqArrObj } from "./cell-runtime.core.js";
import { flattenEffects } from "./effects.core.js";
import { assertStrictJcsCore } from "./jcs.core.js";
import { immutablePropCore } from "./resource.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core.js";
import { type UpcastStep, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";

const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => EFFECT_KINDS.some((v) => v === k);

interface UpcastStepRef {
  readonly fromVer: number;
  readonly upcast: (value: JcsValue) => JcsValue;
}

interface StateCfg {
  readonly indexes: readonly (string | readonly string[])[];
  readonly upcasts: readonly UpcastStepRef[];
}

interface CellState {
  readonly doc?: string;
  readonly summary?: string;
  readonly supersedes?: string;
  readonly retired: boolean;
  readonly limits: CellLimits;
  readonly rights: readonly string[];
  readonly concurrency?: CellConcurrency;
  readonly lifecycle: CellLifecycle;
  readonly hasState: boolean;
  readonly stateSchema: SchemaDef["node"] | null;
  readonly indexes: readonly (string | readonly string[])[];
  readonly stateUpcasts: readonly UpcastStep[];
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>>;
  readonly messages?: Readonly<Record<string, CellMessageManifest>>;
  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
  readonly handlers?: ReadonlyMap<string, HandlerFnT>;
  readonly subscribes?: Readonly<Record<string, CellSubscribeManifest>>;
  readonly subHandlers: ReadonlyMap<string, HandlerFnT>;
  readonly fixtures?: readonly CellFixtureTurn[];
}

const STATE_CFG_MAP = new WeakMap<object, StateCfg>();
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

const isTaintValue = (v: JcsValue | undefined): v is "clean" | "untrusted" => typeof v === "string" && TAINT_VALUES.some((t) => t === v);

const normalizeLifecycle = (opts?: CellModeOptions): CellLifecycle =>
  opts?.lifecycle === "ephemeral"
    ? Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? Object.freeze({ mode: "ephemeral", ttl_ms: opts.ttlMs })
      : fail("ephemeral ttlMs must be > 0")
    : Object.freeze({ mode: "permanent" });

const normalizeLimits = (input: CellLimitsInput): CellLimits => {
  if (input.onMaxAttempts !== undefined && !ON_MAX_ATTEMPTS_MODES.includes(input.onMaxAttempts))
    return fail(`invalid onMaxAttempts ${input.onMaxAttempts}`);
  return Object.freeze({
    ...(input.turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(input.turnBudget, "turnBudget") } : {}),
    ...(input.wireBytes !== undefined ? { wire_bytes_ceiling: assertPosIntCore(input.wireBytes, "wireBytes") } : {}),
    ...(input.onMaxAttempts !== undefined ? { on_max_attempts: input.onMaxAttempts } : {}),
  });
};

const normalizeTransitions = (pairs: readonly TransitionPair[] | undefined, label: string): readonly TransitionPair[] | undefined =>
  pairs === undefined
    ? undefined
    : Array.isArray(pairs)
      ? Object.freeze(
          pairs.map(
            ([from, to]): TransitionPair => [
              assertNonEmptyCore(from, `${label} transition from`),
              assertNonEmptyCore(to, `${label} transition to`),
            ],
          ),
        )
      : fail(`${label} transitions must be array`);

const normalizePrefetch = (views: object, label: string): Readonly<Record<string, PrefetchBindingSpec>> =>
  Object.freeze(
    Object.fromEntries(
      Object.entries(views).map(([slot, entry]): readonly [string, PrefetchBindingSpec] => {
        assertNonEmptyCore(slot, `${label} prefetch slot`);
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "function")
          return fail(`invalid prefetch binding ${label}.${slot}`);
        return [slot, Object.freeze({ view_id: assertSafeEntityIdCore(entry[0], `${label}.${slot} view_id`) })];
      }),
    ),
  );

const normalizeIndex = (fields: string | readonly string[]): string | readonly string[] =>
  typeof fields === "string"
    ? assertNonEmptyCore(fields, "index field")
    : Array.isArray(fields) && fields.length > 0
      ? Object.freeze(fields.map((field) => assertNonEmptyCore(field, "index field")))
      : fail("compound index must be non-empty");

const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
  assertNonEmptyCore(raw.name, "fixture name");
  if (typeof raw.golden !== "boolean") return fail(`fixture ${raw.name} golden must be boolean`);
  if (!Array.isArray(raw.expectEffects)) return fail(`fixture ${raw.name} expectEffects must be array`);
  if (raw.taint !== undefined && !isTaintValue(raw.taint)) return fail(`fixture ${raw.name} invalid taint`);
  if (raw.ts !== undefined && !Number.isFinite(raw.ts)) return fail(`fixture ${raw.name} ts must be finite`);
  const expectEffects = Object.freeze(
    raw.expectEffects.map(
      (e): ExpectedEffectSpec =>
        isEffectKind(e.kind)
          ? Object.freeze({
              kind: e.kind,
              ...(e.target !== undefined ? { target: assertNonEmptyCore(e.target, `fixture ${raw.name} target`) } : {}),
            })
          : fail(`fixture ${raw.name} invalid effect kind`),
    ),
  );
  const prefetched =
    raw.prefetched !== undefined
      ? Object.freeze(
          Object.fromEntries(
            Object.entries(raw.prefetched).map(([slot, v]): readonly [string, { readonly items: readonly JcsObject[] }] => [
              assertNonEmptyCore(slot, `fixture ${raw.name} slot`),
              Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcsCore(v.items), `fixture.${raw.name}.${slot}.items`)) }),
            ]),
          ),
        )
      : undefined;
  return Object.freeze({
    name: raw.name,
    golden: raw.golden,
    message: assertNonEmptyCore(raw.message, `fixture ${raw.name} message`),
    state: raw.state === null ? null : assertStrictJcsCore(raw.state),
    payload: assertStrictJcsCore(raw.payload),
    expectEffects,
    ...(raw.schemaVer !== undefined ? { schemaVer: assertPosIntCore(raw.schemaVer, `fixture ${raw.name} schemaVer`) } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(raw.taint !== undefined ? { taint: raw.taint } : {}),
    ...(raw.ts !== undefined ? { ts: raw.ts } : {}),
  });
};

const makeStateBuilder = <TState>(cfg: StateCfg): StateConfigBuilder<TState> => {
  const obj: StateConfigBuilder<TState> = Object.freeze({
    index: (fields: string | readonly string[]) =>
      makeStateBuilder<TState>({ ...cfg, indexes: Object.freeze([...cfg.indexes, normalizeIndex(fields)]) }),
    upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
      assertPosIntCore(fromVer, "state upcast fromVer");
      if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
      return makeStateBuilder<TState>({
        ...cfg,
        upcasts: Object.freeze([...cfg.upcasts, { fromVer, upcast: (v) => assertStrictJcsCore(Reflect.apply(fn, undefined, [v])) }]),
      });
    },
  });
  STATE_CFG_MAP.set(obj, cfg);
  return obj;
};

const buildModule = (id: string, state: CellState, sha256: (data: string) => string): BuiltCellModule => {
  if (state.doc === undefined) return fail(`cell ${id} missing .doc()`);
  if (state.concurrency === undefined) return fail(`cell ${id} missing mode`);
  if (!state.hasState) return fail(`cell ${id} missing .state()`);
  if (state.fixtures === undefined) return fail(`cell ${id} missing .fixtures()`);
  if (state.messages === undefined && state.subscribes === undefined) return fail(`cell ${id} requires .messages() or .subscribes()`);
  if (state.messages !== undefined && state.handlers === undefined) return fail(`cell ${id} missing .handlers()`);
  const knownMsgs = new Set([...Object.keys(state.messages ?? {}), ...Object.keys(state.subscribes ?? {})]);
  const badFix = state.fixtures.find((fixture) => !knownMsgs.has(fixture.message));
  if (badFix !== undefined) return fail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((s) => s.fromVer),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.fromVer)),
  ];
  const schemaVer = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const staleFixture = state.fixtures.find((fixture) => fixture.schemaVer !== undefined && fixture.schemaVer > schemaVer);
  if (staleFixture !== undefined)
    return fail(`fixture ${id}.${staleFixture.name} schemaVer ${staleFixture.schemaVer} exceeds cell schema_ver ${schemaVer}`);
  const manifest: CellManifest = Object.freeze({
    id,
    doc: state.doc,
    schema_ver: schemaVer,
    concurrency: state.concurrency,
    lifecycle: state.lifecycle,
    retired: state.retired,
    indexes: state.indexes,
    state_schema: state.stateSchema,
    required_rights: state.rights,
    limits: state.limits,
    messages: state.messages ?? Object.freeze({}),
    subscribes: state.subscribes ?? Object.freeze({}),
    ...(state.summary !== undefined ? { summary: state.summary } : {}),
    ...(state.supersedes !== undefined ? { supersedes: state.supersedes } : {}),
    ...(state.prefetch !== undefined ? { prefetch: state.prefetch } : {}),
  });
  const dispatchMap = new Map<string, HandlerFnT>([...(state.handlers ?? []), ...state.subHandlers]);
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, dispatchMap, sha256),
    fixtures: state.fixtures,
    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schemaVer, fromVer, value),
    upcastSignal: (message: string, fromVer: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schemaVer, fromVer, value),
  });
};

const makeBuilder = <TId extends string, TPhase extends CellBuildPhase>(
  id: string,
  state: CellState,
  sha256: (data: string) => string,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, TPhase> =>
  Object.create(null, {
    doc: immutablePropCore((text: string) =>
      makeBuilder(id, { ...state, doc: once(state.doc, "doc", assertNonEmptyCore(text, "cell doc")) }, sha256),
    ),
    summary: immutablePropCore((text: string) => {
      const clean = assertNonEmptyCore(text, "cell summary");
      return clean.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS
        ? makeBuilder(id, { ...state, summary: clean }, sha256)
        : fail(`cell summary exceeds ${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
    }),
    supersedes: immutablePropCore((cellId: string) =>
      makeBuilder(id, { ...state, supersedes: assertSafeEntityIdCore(cellId, "supersedes cellId") }, sha256),
    ),
    retired: immutablePropCore(() => makeBuilder(id, { ...state, retired: true }, sha256)),
    limits: immutablePropCore((limits: CellLimitsInput) => makeBuilder(id, { ...state, limits: normalizeLimits(limits) }, sha256)),
    rights: immutablePropCore((rights: readonly string[]) =>
      makeBuilder(id, { ...state, rights: Object.freeze([...new Set(rights.map((r) => assertNonEmptyCore(r, "right")))]) }, sha256),
    ),
    partitioned: immutablePropCore((partitionBy: string, opts?: CellModeOptions) =>
      makeBuilder(
        id,
        {
          ...state,
          concurrency: once(
            state.concurrency,
            "mode",
            Object.freeze({ mode: "partitioned", partition_by: assertSafeEntityIdCore(partitionBy, "partitionBy") }),
          ),
          lifecycle: normalizeLifecycle(opts),
        },
        sha256,
      ),
    ),
    stateless: immutablePropCore(() =>
      makeBuilder(
        id,
        {
          ...state,
          concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "stateless" })),
          lifecycle: Object.freeze({ mode: "permanent" }),
          hasState: true,
          stateSchema: null,
        },
        sha256,
      ),
    ),
    singleton: immutablePropCore((opts?: CellModeOptions) =>
      makeBuilder(
        id,
        {
          ...state,
          concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "singleton" })),
          lifecycle: normalizeLifecycle(opts),
        },
        sha256,
      ),
    ),
    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFnT) => {
      if (state.concurrency === undefined) return fail("call mode before .state()");
      if (state.hasState) return fail("state already configured");
      if (!schema?.node) return fail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) });
      const returned = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
      if (typeof returned !== "object" || returned === null) return fail("invalid StateConfigBuilder returned");
      const nextObj: object = returned;
      const cfg = STATE_CFG_MAP.get(nextObj);
      if (cfg === undefined) return fail("invalid StateConfigBuilder returned");
      return makeBuilder(
        id,
        { ...state, hasState: true, stateSchema: schema.node, indexes: cfg.indexes, stateUpcasts: cfg.upcasts },
        sha256,
      );
    }),
    prefetch: immutablePropCore((views: object) =>
      state.hasState
        ? makeBuilder(id, { ...state, prefetch: normalizePrefetch(views, id) }, sha256)
        : fail("call .state() before .prefetch()"),
    ),
    messages: immutablePropCore(
      (
        msgs: Readonly<
          Record<
            string,
            {
              readonly schema: SchemaDef;
              readonly prefetch?: object;
              readonly requireClean?: boolean;
              readonly requireRight?: string;
              readonly transitions?: readonly TransitionPair[];
              readonly upcast?: HandlerFnT;
            }
          >
        >,
      ) => {
        if (!state.hasState) return fail("call .state() before .messages()");
        if (state.messages !== undefined) return fail("messages already configured");
        const entries = Object.entries(msgs);
        if (entries.length === 0) return fail("messages must be non-empty");
        const signalUpcasts = new Map<string, readonly UpcastStep[]>();
        const messages = Object.freeze(
          Object.fromEntries(
            entries.map(([name, spec]): readonly [string, CellMessageManifest] => {
              assertSafeEntityIdCore(name, "message name");
              if (!spec?.schema?.node) return fail(`message ${id}.${name} missing schema`);
              if (spec.upcast !== undefined) {
                const steps: UpcastStep[] = [];
                Reflect.apply(spec.upcast, undefined, [Object.freeze({ from: makeUpcastFrom(steps) })]);
                signalUpcasts.set(name, finalizeSteps(steps, `${id}.${name}`));
              }
              const transitions = normalizeTransitions(spec.transitions, `${id}.${name}`);
              return [
                name,
                Object.freeze({
                  schema: spec.schema.node,
                  require_clean: spec.requireClean === true,
                  ...(spec.prefetch !== undefined ? { prefetch: normalizePrefetch(spec.prefetch, `${id}.${name}`) } : {}),
                  ...(spec.requireRight !== undefined
                    ? { require_right: assertNonEmptyCore(spec.requireRight, `${id}.${name}.requireRight`) }
                    : {}),
                  ...(transitions !== undefined ? { transitions } : {}),
                }),
              ];
            }),
          ),
        );
        return makeBuilder(id, { ...state, messages, signalUpcasts }, sha256);
      },
    ),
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
      return makeBuilder(id, { ...state, handlers: map }, sha256);
    }),
    subscribes: immutablePropCore(
      (
        subs: Readonly<
          Record<
            string,
            {
              readonly schema: SchemaDef;
              readonly requireClean?: boolean;
              readonly transitions?: readonly TransitionPair[];
              readonly handle: HandlerFnT;
            }
          >
        >,
      ) => {
        if (!state.hasState) return fail("call .state() before .subscribes()");
        if (state.subscribes !== undefined) return fail("subscribes already configured");
        const entries = Object.entries(subs);
        if (entries.length === 0) return fail("subscribes must be non-empty");
        const subHandlers = new Map<string, HandlerFnT>();
        const subscribes = Object.freeze(
          Object.fromEntries(
            entries.map(([topic, spec]): readonly [string, CellSubscribeManifest] => {
              if (!topic.startsWith("topic.") || topic.length <= 6) return fail(`invalid topic ${topic}`);
              if (!spec?.schema?.node || typeof spec.handle !== "function") return fail(`invalid subscribe spec ${topic}`);
              subHandlers.set(topic, spec.handle);
              const transitions = normalizeTransitions(spec.transitions, topic);
              return [
                topic,
                Object.freeze({
                  schema: spec.schema.node,
                  require_clean: spec.requireClean === true,
                  ...(transitions !== undefined ? { transitions } : {}),
                }),
              ];
            }),
          ),
        );
        return makeBuilder(id, { ...state, subscribes, subHandlers }, sha256);
      },
    ),
    fixtures: immutablePropCore((fn: HandlerFnT) => {
      if (!state.hasState) return fail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return fail("fixtures already configured");
      const rawList = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
      if (!Array.isArray(rawList)) return fail("fixtures callback must return array");
      return makeBuilder(id, { ...state, fixtures: Object.freeze(rawList.map(normalizeFixture)) }, sha256);
    }),
    build: immutablePropCore(() => buildModule(id, state, sha256)),
  });

export const createCellBuilderCore = <const TId extends string>(
  id: TId,
  sha256: (data: string) => string,
): CellBuilder<TId, "partitioned", null, Readonly<Record<never, never>>, Readonly<Record<never, never>>, EmptyViews, InitialCellPhase> =>
  makeBuilder<TId, InitialCellPhase>(assertSafeEntityIdCore(id, "cell id"), EMPTY_CELL, sha256);

export { flattenEffects };
