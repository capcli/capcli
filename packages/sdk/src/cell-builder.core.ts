import { type BuiltCellModule, FROZEN_LIMITS, type SchemaDef, assertStrictJcs, isArrayOf, objectEntries } from "@capcli/protocol";
import type { EmptyViews, InitialCellPhase, StateConfigBuilder } from "./builder.phase.types.js";
import type { CellBuilder } from "./builder.types.js";
import {
  type CellState,
  type StateCfg,
  buildCellModule,
  normalizeFixture,
  normalizeIndex,
  normalizeLimits,
  normalizeMessages,
  normalizePrefetch,
  normalizeRights,
  normalizeSubscribes,
} from "./cell-normalize.core.js";
import type { TurnHandlerFn } from "./cell-runtime.core.js";
import {
  assertNonEmptyCore,
  assertPosIntCore,
  assertSafeEntityIdCore,
  checkedSchemaValue,
  fail,
  isRecord,
  isUnknownFn,
} from "./fail.core.js";
import { isSchemaNodeCarrier, mergeMeta, once } from "./schema.core.js";

const EMPTY_CELL: CellState = {
  retired: false,
  limits: Object.freeze({}),
  rights: Object.freeze([]),
  hasState: false,
  stateSchema: null,
  indexes: Object.freeze([]),
  stateUpcasts: Object.freeze([]),
  signalUpcasts: new Map(),
  subHandlers: new Map(),
};

/**
 * State-config provenance without brand symbols or descriptor reflection:
 * each builder this module mints is registered in a WeakMap keyed by the
 * builder object itself, tagged with the owning cell builder's token.
 * A configure callback returning anything else (or another cell's builder)
 * is rejected; the config never travels on the public object.
 */
interface StateCfgEntry {
  readonly owner: WeakKey;
  readonly cfg: StateCfg;
}

/** The single provenance table; mutation is encapsulated in its owner. */
class StateCfgRegistry {
  private readonly byBuilder = new WeakMap<WeakKey, StateCfgEntry>();

  register(builder: WeakKey, entry: StateCfgEntry): void {
    this.byBuilder.set(builder, entry);
  }

  lookup(builder: WeakKey): StateCfgEntry | undefined {
    return this.byBuilder.get(builder);
  }
}

const stateCfgRegistry = new StateCfgRegistry();

const makeStateBuilder = <TState>(cfg: StateCfg, owner: WeakKey): StateConfigBuilder<TState> => {
  const builder: StateConfigBuilder<TState> = Object.freeze({
    index: (fields: string | readonly string[]) =>
      makeStateBuilder<TState>({ ...cfg, indexes: Object.freeze([...cfg.indexes, normalizeIndex(fields)]) }, owner),
    upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
      assertPosIntCore(fromVer, "state upcast fromVer");
      if (!isSchemaNodeCarrier(schema) || !isUnknownFn(fn)) return fail("upcast requires SchemaDef and function");
      return makeStateBuilder<TState>(
        {
          ...cfg,
          // Wire value is validated against the old schema before fn sees it.
          upcasts: Object.freeze([
            ...cfg.upcasts,
            { fromVer, upcast: (v) => assertStrictJcs(fn(checkedSchemaValue(schema, v, "state upcast input"))) },
          ]),
        },
        owner,
      );
    },
  });
  stateCfgRegistry.register(builder, { owner, cfg });
  return builder;
};

/** Unphased internal builder; every argument is narrowed from `unknown` in cell-normalize/fail guards. */
interface CellBuilderCore {
  readonly doc: (text: string) => CellBuilderCore;
  readonly summary: (text: string) => CellBuilderCore;
  readonly meta: (key: unknown, value: unknown) => CellBuilderCore;
  readonly supersedes: (cellId: string) => CellBuilderCore;
  readonly retired: () => CellBuilderCore;
  readonly limits: (limits: unknown) => CellBuilderCore;
  readonly rights: (rights: unknown) => CellBuilderCore;
  readonly partitioned: (partitionBy: string) => CellBuilderCore;
  readonly stateless: () => CellBuilderCore;
  readonly singleton: () => CellBuilderCore;
  readonly state: (schema: unknown, configure?: unknown) => CellBuilderCore;
  readonly prefetch: (views: unknown) => CellBuilderCore;
  readonly messages: (msgs: unknown) => CellBuilderCore;
  readonly handlers: (handlers: unknown) => CellBuilderCore;
  readonly subscribes: (subs: unknown) => CellBuilderCore;
  readonly fixtures: (fn: unknown) => CellBuilderCore;
  readonly build: () => BuiltCellModule;
}

const makeBuilder = (id: string, state: CellState, cfgOwner: WeakKey): CellBuilderCore => {
  const next = (patch: Partial<CellState>): CellBuilderCore => makeBuilder(id, { ...state, ...patch }, cfgOwner);
  return Object.freeze({
    doc: (text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, "cell doc")) }),
    summary: (text: string) => {
      const clean = assertNonEmptyCore(text, "cell summary");
      return clean.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS
        ? next({ summary: clean })
        : fail(`cell summary exceeds ${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
    },
    meta: (key: unknown, value: unknown) => next({ meta: mergeMeta(state.meta, key, value, `cell ${id}`) }),
    supersedes: (cellId: string) => next({ supersedes: assertSafeEntityIdCore(cellId, "supersedes cellId") }),
    retired: () => next({ retired: true }),
    limits: (limits: unknown) => next({ limits: normalizeLimits(limits) }),
    rights: (rights: unknown) => next({ rights: normalizeRights(rights) }),
    partitioned: (partitionBy: string) =>
      next({
        concurrency: once(
          state.concurrency,
          "mode",
          Object.freeze({ mode: "partitioned" as const, partition_by: assertSafeEntityIdCore(partitionBy, "partitionBy") }),
        ),
      }),
    stateless: () =>
      next({
        concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "stateless" as const })),
        hasState: true,
        stateSchema: null,
      }),
    singleton: () => next({ concurrency: once(state.concurrency, "mode", Object.freeze({ mode: "singleton" as const })) }),
    state: (schema: unknown, configure?: unknown) => {
      if (state.concurrency === undefined) return fail("call mode before .state()");
      if (state.hasState) return fail("state already configured");
      if (!isSchemaNodeCarrier(schema)) return fail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) }, cfgOwner);
      if (configure !== undefined && !isUnknownFn(configure)) return fail("state configure must be a function");
      const returned: unknown = configure !== undefined ? configure(init) : init;
      const entry = isRecord(returned) ? stateCfgRegistry.lookup(returned) : undefined;
      if (entry === undefined || entry.owner !== cfgOwner) return fail("invalid StateConfigBuilder returned");
      return next({ hasState: true, stateSchema: schema.node, indexes: entry.cfg.indexes, stateUpcasts: entry.cfg.upcasts });
    },
    prefetch: (views: unknown) =>
      state.hasState ? next({ prefetch: normalizePrefetch(views, id) }) : fail("call .state() before .prefetch()"),
    messages: (msgs: unknown) => {
      if (!state.hasState) return fail("call .state() before .messages()");
      if (state.messages !== undefined) return fail("messages already configured");
      if (!isRecord(msgs)) return fail("messages must be an object");
      return next(normalizeMessages(id, msgs));
    },
    handlers: (handlers: unknown) => {
      if (state.messages === undefined) return fail("call .messages() before .handlers()");
      if (state.handlers !== undefined) return fail("handlers already configured");
      if (!isRecord(handlers)) return fail("handlers must be an object");
      const msgKeys = Object.keys(state.messages);
      const map = new Map<string, TurnHandlerFn>(
        objectEntries(handlers).map(([k, v]): readonly [string, TurnHandlerFn] =>
          isUnknownFn(v) ? [k, (args) => v(args)] : fail(`handler ${id}.${k} must be function`),
        ),
      );
      if (map.size !== msgKeys.length || msgKeys.some((k) => !map.has(k))) return fail(`handlers on ${id} must match messages exactly`);
      return next({ handlers: map });
    },
    subscribes: (subs: unknown) => {
      if (!state.hasState) return fail("call .state() before .subscribes()");
      if (state.subscribes !== undefined) return fail("subscribes already configured");
      if (!isRecord(subs)) return fail("subscribes must be an object");
      return next(normalizeSubscribes(subs));
    },
    fixtures: (fn: unknown) => {
      if (!state.hasState) return fail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return fail("fixtures already configured");
      if (!isUnknownFn(fn)) return fail("fixtures requires a function");
      const rawList: unknown = fn(Object.freeze({ turn: normalizeFixture }));
      if (!isArrayOf(rawList)) return fail("fixtures callback must return array");
      return next({ fixtures: Object.freeze(rawList.map(normalizeFixture)) });
    },
    build: () => buildCellModule(id, state),
  });
};

type InitialCellBuilder<TId extends string> = CellBuilder<
  TId,
  "partitioned",
  null,
  Readonly<Record<never, never>>,
  Readonly<Record<never, never>>,
  EmptyViews,
  InitialCellPhase
>;

/**
 * The phased public surface is compile-time only: the runtime object is
 * the unphased core, whose build() validates readiness (assertReady).
 * Narrowing checks the method shape actually present on the builder.
 */
const isPhasedCellBuilder = <TId extends string>(builder: CellBuilderCore): builder is CellBuilderCore & InitialCellBuilder<TId> =>
  [
    builder.doc,
    builder.summary,
    builder.meta,
    builder.supersedes,
    builder.retired,
    builder.limits,
    builder.rights,
    builder.partitioned,
    builder.stateless,
    builder.singleton,
    builder.state,
    builder.prefetch,
    builder.messages,
    builder.handlers,
    builder.subscribes,
    builder.fixtures,
    builder.build,
  ].every((fn) => typeof fn === "function");

export const cell = <const TId extends string>(id: TId): InitialCellBuilder<TId> => {
  const builder = makeBuilder(assertSafeEntityIdCore(id, "cell id"), EMPTY_CELL, Object.freeze({}));
  return isPhasedCellBuilder<TId>(builder) ? builder : fail("cell builder shape corrupt");
};
