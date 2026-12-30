import {
  type BuiltCellModule,
  FROZEN_LIMITS,
  type SchemaDef,
  assertStrictJcs,
  contractFail,
  isArrayOf,
  isPlainRecord,
  objectEntries,
} from "@capcli/protocol";
import { type PhasedNext, makePhasedBuilder } from "./builder.core.js";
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
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, checkedSchemaValue, isFn } from "./fail.core.js";
import { isSchemaNodeCarrier, mergeMeta, once } from "./schema.core.js";

const emptyCell = (): CellState => ({
  retired: false,
  limits: Object.freeze({}),
  rights: Object.freeze([]),
  hasState: false,
  stateSchema: null,
  indexes: Object.freeze([]),
  stateUpcasts: Object.freeze([]),
  signalUpcasts: new Map(),
  subHandlers: new Map(),
});

interface StateCfgEntry {
  readonly owner: WeakKey;
  readonly cfg: StateCfg;
}

const STATE_CFG_KEY: unique symbol = Symbol("capcli.stateCfg");

const isStateCfgEntry = (value: unknown): value is StateCfgEntry =>
  isPlainRecord(value) &&
  typeof value["owner"] === "object" &&
  value["owner"] !== null &&
  isPlainRecord(value["cfg"]) &&
  isArrayOf(value["cfg"]["indexes"]) &&
  isArrayOf(value["cfg"]["upcasts"]);

const stateCfgEntryOf = (builder: unknown): StateCfgEntry | undefined => {
  if (!((typeof builder === "object" && builder !== null) || typeof builder === "function")) return undefined;
  const raw: unknown = Object.getOwnPropertyDescriptor(builder, STATE_CFG_KEY)?.value;
  return isStateCfgEntry(raw) ? raw : undefined;
};

const makeStateBuilder = <TState>(cfg: StateCfg, owner: WeakKey): StateConfigBuilder<TState> =>
  makePhasedBuilder<StateCfg, StateConfigBuilder<TState>, StateConfigBuilder<TState>>(
    cfg,
    (state, next): StateConfigBuilder<TState> => ({
      index: (fields: string | readonly string[]) => next({ indexes: Object.freeze([...state.indexes, normalizeIndex(fields)]) }),
      upcast: <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
        assertPosIntCore(fromVer, "state upcast from_ver");
        if (!isSchemaNodeCarrier(schema) || !isFn(fn)) return contractFail("upcast requires SchemaDef and function");
        return next({
          upcasts: Object.freeze([
            ...state.upcasts,
            { from_ver: fromVer, upcast: (v) => assertStrictJcs(fn(checkedSchemaValue(schema, v, "state upcast input"))) },
          ]),
        });
      },
    }),
    ["index", "upcast"],
    "state config",
    (builder, state) => {
      Object.defineProperty(builder, STATE_CFG_KEY, { value: Object.freeze({ owner, cfg: state }) });
    },
  );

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

const recordPhase = (
  state: CellState,
  next: PhasedNext<CellState>,
  label: string,
  configured: boolean,
  value: unknown,
  normalize: (record: Readonly<Record<string, unknown>>) => Partial<CellState>,
): CellBuilderCore => {
  if (!state.hasState) return contractFail(`call .state() before .${label}()`);
  if (configured) return contractFail(`${label} already configured`);
  if (!isPlainRecord(value)) return contractFail(`${label} must be an object`);
  return next(normalize(value));
};

const cellMethods =
  (id: string, cfgOwner: WeakKey) =>
  (state: CellState, next: PhasedNext<CellState>): CellBuilderCore => ({
    doc: (text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, "cell doc")) }),
    summary: (text: string) => {
      const clean = assertNonEmptyCore(text, "cell summary");
      return clean.length <= FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS
        ? next({ summary: clean })
        : contractFail(`cell summary exceeds ${FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS} chars`);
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
      if (state.concurrency === undefined) return contractFail("call mode before .state()");
      if (state.hasState) return contractFail("state already configured");
      if (!isSchemaNodeCarrier(schema)) return contractFail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) }, cfgOwner);
      if (configure !== undefined && !isFn(configure)) return contractFail("state configure must be a function");
      const returned: unknown = configure !== undefined ? configure(init) : init;
      const entry = stateCfgEntryOf(returned);
      if (entry === undefined || entry.owner !== cfgOwner) return contractFail("invalid StateConfigBuilder returned");
      return next({ hasState: true, stateSchema: schema.node, indexes: entry.cfg.indexes, stateUpcasts: entry.cfg.upcasts });
    },
    prefetch: (views: unknown) =>
      state.hasState ? next({ prefetch: normalizePrefetch(views, id) }) : contractFail("call .state() before .prefetch()"),
    messages: (msgs: unknown) =>
      recordPhase(state, next, "messages", state.messages !== undefined, msgs, (record) => normalizeMessages(id, record)),
    handlers: (handlers: unknown) => {
      if (state.messages === undefined) return contractFail("call .messages() before .handlers()");
      if (state.handlers !== undefined) return contractFail("handlers already configured");
      if (!isPlainRecord(handlers)) return contractFail("handlers must be an object");
      const msgKeys = Object.keys(state.messages);
      const map = new Map<string, TurnHandlerFn>(
        objectEntries(handlers).map(([k, v]): readonly [string, TurnHandlerFn] =>
          isFn(v) ? [k, (args) => v(args)] : contractFail(`handler ${id}.${k} must be function`),
        ),
      );
      if (map.size !== msgKeys.length || msgKeys.some((k) => !map.has(k)))
        return contractFail(`handlers on ${id} must match messages exactly`);
      return next({ handlers: map });
    },
    subscribes: (subs: unknown) =>
      recordPhase(state, next, "subscribes", state.subscribes !== undefined, subs, (record) => normalizeSubscribes(record)),
    fixtures: (fn: unknown) => {
      if (!state.hasState) return contractFail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return contractFail("fixtures already configured");
      if (!isFn(fn)) return contractFail("fixtures requires a function");
      const rawList: unknown = fn(Object.freeze({ turn: normalizeFixture }));
      if (!isArrayOf(rawList)) return contractFail("fixtures callback must return array");
      return next({ fixtures: Object.freeze(rawList.map(normalizeFixture)) });
    },
    build: () => buildCellModule(id, state),
  });

type InitialCellBuilder<TId extends string> = CellBuilder<
  TId,
  "partitioned",
  null,
  Readonly<Record<never, never>>,
  Readonly<Record<never, never>>,
  EmptyViews,
  InitialCellPhase
>;

const CELL_BUILDER_KEYS: readonly string[] = [
  "doc",
  "summary",
  "meta",
  "supersedes",
  "retired",
  "limits",
  "rights",
  "partitioned",
  "stateless",
  "singleton",
  "state",
  "prefetch",
  "messages",
  "handlers",
  "subscribes",
  "fixtures",
  "build",
];

export const cell = <const TId extends string>(id: TId): InitialCellBuilder<TId> =>
  makePhasedBuilder<CellState, CellBuilderCore, InitialCellBuilder<TId>>(
    emptyCell(),
    cellMethods(assertSafeEntityIdCore(id, "cell id"), Object.freeze({})),
    CELL_BUILDER_KEYS,
    "cell",
  );
