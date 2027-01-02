import {
  type BuiltCellModule,
  type CellConcurrency,
  type CellFixtureTurn,
  type CellLimits,
  type CellManifest,
  type CellMessageManifest,
  type CellSubscribeManifest,
  EFFECT_KINDS,
  type ExpectedEffectSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type SchemaDef,
  type SchemaMetaMap,
  type SchemaNode,
  TAINT_VALUES,
  type TransitionPair,
  assertClosedKeys,
  assertStrictJcs,
  contractFail,
  decodeStruct,
  fromEntries,
  isArrayOf,
  isPlainRecord,
  objectEntries,
  optBool,
  optObj,
  optStr,
  reqEnum,
  reqNum,
  reqObjArr,
  reqObjValue,
} from "@capcli/protocol";
import {
  type PhasedNext,
  assertNonEmptyCore,
  assertPosIntCore,
  assertSafeEntityIdCore,
  checkedSchemaValue,
  isFn,
  makePhasedBuilder,
  once,
} from "./builder.core.js";
import type { CellDocStep, StateConfigBuilder } from "./builder.types.js";
import { type TurnHandlerFn, type UpcastStep, buildHandle, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./cell-runtime.core.js";
import { isSchemaNodeCarrier, mergeMeta, normalizePrefetchParams } from "./schema.core.js";

interface StateCfg {
  readonly indexes: readonly (string | readonly string[])[];
  readonly upcasts: readonly UpcastStep[];
}

interface CellState {
  readonly doc?: string;
  readonly meta?: SchemaMetaMap;
  readonly summary?: string;
  readonly supersedes?: string;
  readonly retired: boolean;
  readonly limits: CellLimits;
  readonly rights: readonly string[];
  readonly concurrency?: CellConcurrency;
  readonly hasState: boolean;
  readonly stateSchema: SchemaNode | null;
  readonly indexes: readonly (string | readonly string[])[];
  readonly stateUpcasts: readonly UpcastStep[];
  readonly prefetch?: Readonly<Record<string, PrefetchBindingSpec>>;
  readonly messages?: Readonly<Record<string, CellMessageManifest>>;
  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
  readonly handlers?: ReadonlyMap<string, TurnHandlerFn>;
  readonly subscribes?: Readonly<Record<string, CellSubscribeManifest>>;
  readonly subHandlers: ReadonlyMap<string, TurnHandlerFn>;
  readonly fixtures?: readonly CellFixtureTurn[];
}

export const normalizeLimits = (input: unknown): CellLimits =>
  decodeStruct(input, { turn_budget_ceiling: { kind: "int", optional: true, min: 1 } }, { label: "limits" });

const normalizeTransitions = (pairs: unknown, label: string): readonly TransitionPair[] | undefined => {
  if (pairs === undefined) return undefined;
  if (!isArrayOf(pairs)) return contractFail(`${label} transitions must be array`);
  return Object.freeze(
    pairs.map((pair): TransitionPair => {
      if (!isArrayOf(pair) || pair.length !== 2) return contractFail(`${label} transition must be a [from, to] pair`);
      const [from, to] = pair;
      if (typeof from !== "string" || typeof to !== "string") return contractFail(`${label} transition must be a [from, to] pair`);
      return [assertNonEmptyCore(from, `${label} transition from`), assertNonEmptyCore(to, `${label} transition to`)];
    }),
  );
};

export const normalizePrefetch = (views: unknown, label: string): Readonly<Record<string, PrefetchBindingSpec>> => {
  if (!isPlainRecord(views)) return contractFail(`prefetch ${label} must be a record of [viewId, bind descriptors] slots`);
  return Object.freeze(
    fromEntries(
      objectEntries(views).map(([slot, entry]): readonly [string, PrefetchBindingSpec] => {
        assertNonEmptyCore(slot, `${label} prefetch slot`);
        if (!isArrayOf(entry) || entry.length !== 2 || typeof entry[0] !== "string")
          return contractFail(`invalid prefetch binding ${label}.${slot}: expected [viewId, { param: bind.payload/state/const }]`);
        const viewId = assertSafeEntityIdCore(entry[0], `${label}.${slot} view_id`);
        const params = normalizePrefetchParams(entry[1], `${label}.${slot}`);
        return [slot, Object.freeze({ view_id: viewId, params })];
      }),
    ),
  );
};

const RIGHT_RE = /^(emit|io|view):[A-Za-z0-9_*-]+(\.[A-Za-z0-9_*-]+)*$/;
const REQUIRE_RIGHT_RE = /^(approve|emit|io|view):[A-Za-z0-9_-]+(\.[A-Za-z0-9_*-]+)*$/;

export const normalizeRights = (rights: unknown): readonly string[] => {
  if (!isArrayOf(rights)) return contractFail("rights must be an array");
  return Object.freeze([
    ...new Set(
      rights.map((r) =>
        typeof r === "string" && RIGHT_RE.test(r) ? r : contractFail(`invalid cell right ${String(r)}; expected emit:|io:|view:<target>`),
      ),
    ),
  ]);
};

const normalizeRequireRight = (right: unknown, label: string): string =>
  typeof right === "string" && REQUIRE_RIGHT_RE.test(right)
    ? right
    : contractFail(`invalid require_right ${label}: ${String(right)}; expected approve:|emit:|io:|view:<target>`);

export const normalizeIndex = (fields: string | readonly string[]): string | readonly string[] => {
  if (typeof fields === "string") return assertNonEmptyCore(fields, "index field");
  if (!isArrayOf(fields) || fields.length === 0) return contractFail("compound index must be non-empty");
  return Object.freeze(fields.map((field) => assertNonEmptyCore(field, "index field")));
};

const narrowUpcastStep = (label: string, value: unknown): UpcastStep => {
  const step = reqObjValue(value, `message ${label} upcast`, {
    fail: () => contractFail(`message ${label} upcast must return u.from(...)`),
  });
  const upcastFn = step["upcast"];
  if (!isFn(upcastFn)) return contractFail(`message ${label} upcast must return u.from(...)`);
  const from_ver = reqNum(step, "from_ver", { fail: () => contractFail(`message ${label} upcast must return u.from(...)`) });
  return { from_ver: assertPosIntCore(from_ver, `${label} upcast from_ver`), upcast: (v) => assertStrictJcs(upcastFn(v)) };
};

const collectSignalUpcasts = (label: string, upcast: unknown): readonly UpcastStep[] => {
  if (!isFn(upcast)) return contractFail(`message ${label} upcast must be a function`);
  const finalStep: unknown = upcast(Object.freeze({ from: makeUpcastFrom([]) }));
  if (!isPlainRecord(finalStep)) return contractFail(`message ${label} upcast must return u.from(...)`);
  const steps = finalStep["steps"];
  if (steps !== undefined && !isArrayOf(steps)) return contractFail(`message ${label} upcast steps must be an array`);
  return finalizeSteps(
    steps !== undefined ? steps.map((step) => narrowUpcastStep(label, step)) : [narrowUpcastStep(label, finalStep)],
    label,
  );
};

const requireCleanOf = (spec: JcsObject, label: string): boolean =>
  optBool(spec, "require_clean", { label: `${label} require_clean` }) ?? false;

interface ManifestBase {
  readonly schema: SchemaNode;
  readonly require_clean: boolean;
  readonly transitions?: readonly TransitionPair[] | undefined;
}

const manifestBaseOf = (specObj: JcsObject, label: string, schemaNode: SchemaNode): ManifestBase => {
  const transitions = normalizeTransitions(specObj["transitions"], label);
  return {
    schema: schemaNode,
    require_clean: requireCleanOf(specObj, label),
    ...(transitions !== undefined ? { transitions } : {}),
  };
};

export const normalizeMessages = (
  id: string,
  msgs: Readonly<Record<string, unknown>>,
): {
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
} => {
  const entries = objectEntries(msgs);
  if (entries.length === 0) return contractFail("messages must be non-empty");
  const signalUpcasts = new Map<string, readonly UpcastStep[]>();
  const msgEntries: (readonly [string, CellMessageManifest])[] = [];
  for (const [name, spec] of entries) {
    assertSafeEntityIdCore(name, "message name");
    if (!isPlainRecord(spec) || !isSchemaNodeCarrier(spec["schema"])) return contractFail(`message ${id}.${name} missing schema`);
    const schema = spec["schema"];
    const specObj = reqObjValue(spec, `message ${id}.${name}`);
    assertClosedKeys(specObj, ["schema", "prefetch", "require_clean", "require_right", "transitions", "upcast"], `message ${id}.${name}`);
    if (specObj["upcast"] !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, specObj["upcast"]));
    msgEntries.push([
      name,
      Object.freeze({
        ...manifestBaseOf(specObj, `${id}.${name}`, schema.node),
        ...(specObj["prefetch"] !== undefined ? { prefetch: normalizePrefetch(specObj["prefetch"], `${id}.${name}`) } : {}),
        ...(specObj["require_right"] !== undefined
          ? { require_right: normalizeRequireRight(specObj["require_right"], `${id}.${name}`) }
          : {}),
      }),
    ]);
  }
  return { messages: Object.freeze(fromEntries(msgEntries)), signalUpcasts };
};

export const normalizeSubscribes = (
  subs: Readonly<Record<string, unknown>>,
): {
  readonly subscribes: Readonly<Record<string, CellSubscribeManifest>>;
  readonly subHandlers: ReadonlyMap<string, TurnHandlerFn>;
} => {
  const entries = objectEntries(subs);
  if (entries.length === 0) return contractFail("subscribes must be non-empty");
  const subHandlers = new Map<string, TurnHandlerFn>();
  const subEntries: (readonly [string, CellSubscribeManifest])[] = [];
  for (const [topic, spec] of entries) {
    if (!topic.startsWith("topic.") || topic.length <= 6) return contractFail(`invalid topic ${topic}`);
    if (!isPlainRecord(spec) || !isSchemaNodeCarrier(spec["schema"]) || !isFn(spec["handle"]))
      return contractFail(`invalid subscribe spec ${topic}`);
    const schema = spec["schema"];
    const handle = spec["handle"];
    const specObj = reqObjValue(spec, `subscribe ${topic}`);
    assertClosedKeys(specObj, ["schema", "require_clean", "transitions", "handle"], `subscribe ${topic}`);
    subHandlers.set(topic, (args) => handle(args));
    subEntries.push([topic, Object.freeze(manifestBaseOf(specObj, topic, schema.node))]);
  }
  return { subscribes: Object.freeze(fromEntries(subEntries)), subHandlers };
};

const normalizeExpectEffects = (name: string, list: unknown): readonly ExpectedEffectSpec[] => {
  if (!isArrayOf(list)) return contractFail(`fixture ${name} expect_effects must be array`);
  return Object.freeze(
    list.map((e): ExpectedEffectSpec => {
      const effect = reqObjValue(e, `fixture ${name} effect`, { fail: () => contractFail(`fixture ${name} invalid effect kind`) });
      assertClosedKeys(effect, ["kind", "target"], `fixture ${name} effect`);
      const kind = reqEnum(effect, "kind", EFFECT_KINDS, { fail: () => contractFail(`fixture ${name} invalid effect kind`) });
      const target = optStr(effect, "target", { label: `fixture ${name} target` });
      return Object.freeze({
        kind,
        ...(target !== undefined ? { target: assertNonEmptyCore(target, `fixture ${name} target`) } : {}),
      });
    }),
  );
};

const normalizeFixturePrefetch = (
  name: string,
  raw: JcsObject,
): Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined => {
  const prefetched = optObj(raw, "prefetched", { label: `fixture ${name} prefetched` });
  if (prefetched === undefined) return undefined;
  const strict = reqObjValue(assertStrictJcs(prefetched), `fixture ${name} prefetched`);
  return Object.freeze(
    fromEntries(
      objectEntries(strict).map(([slot, v]): readonly [string, { readonly items: readonly JcsObject[] }] => {
        const slotObj = reqObjValue(v, `fixture ${name}.${slot}`, {
          fail: () => contractFail(`fixture ${name}.${slot} must be { items }`),
        });
        assertClosedKeys(slotObj, ["items"], `fixture ${name}.${slot}`);
        return [
          assertNonEmptyCore(slot, `fixture ${name} slot`),
          Object.freeze({ items: Object.freeze(reqObjArr(slotObj, "items", { label: `fixture.${name}.${slot}.items` })) }),
        ];
      }),
    ),
  );
};

export const normalizeFixture = (raw: unknown): CellFixtureTurn => {
  const fields = decodeStruct(
    raw,
    {
      name: { kind: "string", non_empty: true },
      golden: { kind: "boolean" },
      message: { kind: "string" },
      state: { kind: "jcs" },
      payload: { kind: "jcs" },
      expect_effects: { kind: "jcs" },
      schema_ver: { kind: "number", optional: true },
      prefetched: { kind: "object", optional: true },
      taint: { kind: "enum", optional: true, values: TAINT_VALUES },
      ts: { kind: "number", optional: true },
    },
    { label: "fixture turn" },
  );
  const name = assertNonEmptyCore(fields.name, "fixture name");
  const prefetched = fields.prefetched === undefined ? undefined : normalizeFixturePrefetch(name, { prefetched: fields.prefetched });
  return Object.freeze({
    name,
    golden: fields.golden,
    message: assertNonEmptyCore(fields.message, `fixture ${name} message`),
    state: fields.state === null ? null : assertStrictJcs(fields.state),
    payload: assertStrictJcs(fields.payload),
    expect_effects: normalizeExpectEffects(name, fields.expect_effects),
    ...(fields.schema_ver !== undefined ? { schema_ver: assertPosIntCore(fields.schema_ver, `fixture ${name} schema_ver`) } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(fields.taint !== undefined ? { taint: fields.taint } : {}),
    ...(fields.ts !== undefined ? { ts: fields.ts } : {}),
  });
};

const assertReady = (id: string, state: CellState): readonly CellFixtureTurn[] => {
  const missing: readonly (readonly [boolean, string])[] = [
    [state.doc === undefined, "missing .doc()"],
    [state.concurrency === undefined, "missing mode"],
    [!state.hasState, "missing .state()"],
    [state.fixtures === undefined, "missing .fixtures()"],
    [state.messages === undefined && state.subscribes === undefined, "requires .messages() or .subscribes()"],
    [state.messages !== undefined && state.handlers === undefined, "missing .handlers()"],
  ];
  for (const [absent, what] of missing) if (absent) return contractFail(`cell ${id} ${what}`);
  return state.fixtures ?? contractFail(`cell ${id} missing .fixtures()`);
};

const assertPartitionKeySatisfied = (id: string, state: CellState): void => {
  if (state.concurrency?.mode !== "partitioned") return;
  const key = state.concurrency.partition_by;
  const schemas: readonly (SchemaNode | null)[] = [
    state.stateSchema,
    ...Object.values(state.messages ?? {}).map((m) => m.schema),
    ...Object.values(state.subscribes ?? {}).map((m) => m.schema),
  ];
  let provable = true;
  for (const schema of schemas) {
    let node = schema;
    while (node !== null && (node.kind === "optional" || node.kind === "nullable")) node = node.inner;
    if (node === null || node.kind !== "object") {
      provable = false;
      continue;
    }
    if (Object.hasOwn(node.properties, key)) return;
  }
  if (provable) contractFail(`cell ${id} partition_by ${key} is in neither state nor any message/subscribe payload schema`);
};

const buildCellManifest = (id: string, state: CellState, schema_ver: number): CellManifest =>
  Object.freeze({
    id,
    doc: state.doc ?? "",
    schema_ver,
    concurrency: state.concurrency ?? Object.freeze({ mode: "stateless" }),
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
    ...(state.meta !== undefined ? { meta: state.meta } : {}),
  });

const buildCellModule = (id: string, state: CellState): BuiltCellModule => {
  const fixtures = assertReady(id, state);
  assertPartitionKeySatisfied(id, state);
  const knownMsgs = new Set([...Object.keys(state.messages ?? {}), ...Object.keys(state.subscribes ?? {})]);
  const badFix = fixtures.find((fixture) => !knownMsgs.has(fixture.message));
  if (badFix !== undefined) return contractFail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((s) => s.from_ver),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.from_ver)),
  ];
  const schema_ver = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const staleFixture = fixtures.find((fixture) => fixture.schema_ver !== undefined && fixture.schema_ver > schema_ver);
  if (staleFixture !== undefined)
    return contractFail(`fixture ${id}.${staleFixture.name} schema_ver ${staleFixture.schema_ver} exceeds cell schema_ver ${schema_ver}`);
  const manifest = buildCellManifest(id, state, schema_ver);
  const dispatchMap = new Map<string, TurnHandlerFn>([...(state.handlers ?? []), ...state.subHandlers]);
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, dispatchMap),
    fixtures,
    upcastState: (from_ver: number, value: JcsValue) => runUpcastChain(stateUpcasts, schema_ver, from_ver, value),
    upcastSignal: (message: string, from_ver: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schema_ver, from_ver, value),
  });
};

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
      upcast: <TOld>(from_ver: number, schema: SchemaDef<TOld>, fn: (old: TOld) => TState) => {
        assertPosIntCore(from_ver, "state upcast from_ver");
        if (!isSchemaNodeCarrier(schema) || !isFn(fn)) return contractFail("upcast requires SchemaDef and function");
        return next({
          upcasts: Object.freeze([
            ...state.upcasts,
            { from_ver: from_ver, upcast: (v) => assertStrictJcs(fn(checkedSchemaValue(schema, v, "state upcast input"))) },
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
    supersedes: (cellId: string) => next({ supersedes: assertSafeEntityIdCore(cellId, "supersedes cell_id") }),
    retired: () => next({ retired: true }),
    limits: (limits: unknown) => next({ limits: normalizeLimits(limits) }),
    rights: (rights: unknown) => next({ rights: normalizeRights(rights) }),
    partitioned: (partitionBy: string) =>
      next({
        concurrency: once(
          state.concurrency,
          "mode",
          Object.freeze({ mode: "partitioned" as const, partition_by: assertSafeEntityIdCore(partitionBy, "partition_by") }),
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

export const cell = <const TId extends string>(id: TId): CellDocStep<TId> =>
  makePhasedBuilder<CellState, CellBuilderCore, CellDocStep<TId>>(
    emptyCell(),
    cellMethods(assertSafeEntityIdCore(id, "cell id"), Object.freeze({})),
    CELL_BUILDER_KEYS,
    "cell",
  );
