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
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type SchemaMetaMap,
  type SchemaNode,
  TAINT_VALUES,
  type Taint,
  type TransitionPair,
  assertStrictJcs,
  fromEntries,
  isArrayOf,
  objectEntries,
  pickOneOf,
} from "@capcli/protocol";
import { type TurnHandlerFn, buildHandle, reqArrObj } from "./cell-runtime.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail, isRecord, isUnknownFn } from "./fail.core.js";
import { normalizePrefetchParams } from "./prefetch-bind.core.js";
import { isSchemaNodeCarrier } from "./schema.core.js";
import { type UpcastStep, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";

/**
 * The single casing/shape normalization boundary for cells: builder-facing
 * camelCase specs (`requireClean`, `turnBudget`, bind descriptors) enter as
 * `unknown`, are narrowed explicitly, and leave as snake_case manifest data
 * (`require_clean`, `turn_budget_ceiling`, `view_id`). No other SDK module
 * translates between the two casings.
 */
export interface StateCfg {
  readonly indexes: readonly (string | readonly string[])[];
  readonly upcasts: readonly UpcastStep[];
}

export interface CellState {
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

const isTaintValue = (v: unknown): v is Taint => typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;

export const normalizeLimits = (input: unknown): CellLimits => {
  if (!isRecord(input)) return fail("limits must be an object");
  const turnBudget = input["turnBudget"];
  if (turnBudget !== undefined && typeof turnBudget !== "number") return fail("turnBudget must be a number");
  return Object.freeze({
    ...(turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(turnBudget, "turnBudget") } : {}),
  });
};

const normalizeTransitions = (pairs: unknown, label: string): readonly TransitionPair[] | undefined => {
  if (pairs === undefined) return undefined;
  if (!isArrayOf(pairs)) return fail(`${label} transitions must be array`);
  return Object.freeze(
    pairs.map((pair): TransitionPair => {
      if (!isArrayOf(pair) || pair.length !== 2) return fail(`${label} transition must be a [from, to] pair`);
      const [from, to] = pair;
      if (typeof from !== "string" || typeof to !== "string") return fail(`${label} transition must be a [from, to] pair`);
      return [assertNonEmptyCore(from, `${label} transition from`), assertNonEmptyCore(to, `${label} transition to`)];
    }),
  );
};

export const normalizePrefetch = (views: unknown, label: string): Readonly<Record<string, PrefetchBindingSpec>> => {
  if (!isRecord(views)) return fail(`prefetch ${label} must be a record of [viewId, bind descriptors] slots`);
  return Object.freeze(
    fromEntries(
      objectEntries(views).map(([slot, entry]): readonly [string, PrefetchBindingSpec] => {
        assertNonEmptyCore(slot, `${label} prefetch slot`);
        if (!isArrayOf(entry) || entry.length !== 2 || typeof entry[0] !== "string")
          return fail(`invalid prefetch binding ${label}.${slot}: expected [viewId, { param: bind.payload/state/const }]`);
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
  if (!isArrayOf(rights)) return fail("rights must be an array");
  return Object.freeze([
    ...new Set(
      rights.map((r) =>
        typeof r === "string" && RIGHT_RE.test(r) ? r : fail(`invalid cell right ${String(r)}; expected emit:|io:|view:<target>`),
      ),
    ),
  ]);
};

const normalizeRequireRight = (right: unknown, label: string): string =>
  typeof right === "string" && REQUIRE_RIGHT_RE.test(right)
    ? right
    : fail(`invalid requireRight ${label}: ${String(right)}; expected approve:|emit:|io:|view:<target>`);

export const normalizeIndex = (fields: string | readonly string[]): string | readonly string[] => {
  if (typeof fields === "string") return assertNonEmptyCore(fields, "index field");
  if (!isArrayOf(fields) || fields.length === 0) return fail("compound index must be non-empty");
  return Object.freeze(fields.map((field) => assertNonEmptyCore(field, "index field")));
};

const narrowUpcastStep = (label: string, value: unknown): UpcastStep => {
  if (!isRecord(value) || typeof value["fromVer"] !== "number" || !isUnknownFn(value["upcast"]))
    return fail(`message ${label} upcast must return u.from(...)`);
  const upcastFn = value["upcast"];
  return { fromVer: assertPosIntCore(value["fromVer"], `${label} upcast fromVer`), upcast: (v) => assertStrictJcs(upcastFn(v)) };
};

const collectSignalUpcasts = (label: string, upcast: unknown): readonly UpcastStep[] => {
  if (!isUnknownFn(upcast)) return fail(`message ${label} upcast must be a function`);
  const finalStep: unknown = upcast(Object.freeze({ from: makeUpcastFrom([]) }));
  if (!isRecord(finalStep)) return fail(`message ${label} upcast must return u.from(...)`);
  const steps = finalStep["steps"];
  if (steps !== undefined && !isArrayOf(steps)) return fail(`message ${label} upcast steps must be an array`);
  return finalizeSteps(
    steps !== undefined ? steps.map((step) => narrowUpcastStep(label, step)) : [narrowUpcastStep(label, finalStep)],
    label,
  );
};

const requireCleanOf = (spec: Readonly<Record<string, unknown>>, label: string): boolean => {
  const value = spec["requireClean"];
  if (value !== undefined && typeof value !== "boolean") return fail(`${label} requireClean must be boolean`);
  return value === true;
};

export const normalizeMessages = (
  id: string,
  msgs: Readonly<Record<string, unknown>>,
): {
  readonly messages: Readonly<Record<string, CellMessageManifest>>;
  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
} => {
  const entries = objectEntries(msgs);
  if (entries.length === 0) return fail("messages must be non-empty");
  const signalUpcasts = new Map<string, readonly UpcastStep[]>();
  const msgEntries: (readonly [string, CellMessageManifest])[] = [];
  for (const [name, spec] of entries) {
    assertSafeEntityIdCore(name, "message name");
    if (!isRecord(spec) || !isSchemaNodeCarrier(spec["schema"])) return fail(`message ${id}.${name} missing schema`);
    if (spec["upcast"] !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, spec["upcast"]));
    const transitions = normalizeTransitions(spec["transitions"], `${id}.${name}`);
    msgEntries.push([
      name,
      Object.freeze({
        schema: spec["schema"].node,
        require_clean: requireCleanOf(spec, `${id}.${name}`),
        ...(spec["prefetch"] !== undefined ? { prefetch: normalizePrefetch(spec["prefetch"], `${id}.${name}`) } : {}),
        ...(spec["requireRight"] !== undefined ? { require_right: normalizeRequireRight(spec["requireRight"], `${id}.${name}`) } : {}),
        ...(transitions !== undefined ? { transitions } : {}),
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
  if (entries.length === 0) return fail("subscribes must be non-empty");
  const subHandlers = new Map<string, TurnHandlerFn>();
  const subEntries: (readonly [string, CellSubscribeManifest])[] = [];
  for (const [topic, spec] of entries) {
    if (!topic.startsWith("topic.") || topic.length <= 6) return fail(`invalid topic ${topic}`);
    if (!isRecord(spec) || !isSchemaNodeCarrier(spec["schema"]) || !isUnknownFn(spec["handle"]))
      return fail(`invalid subscribe spec ${topic}`);
    const handle = spec["handle"];
    subHandlers.set(topic, (args) => handle(args));
    const transitions = normalizeTransitions(spec["transitions"], topic);
    subEntries.push([
      topic,
      Object.freeze({
        schema: spec["schema"].node,
        require_clean: requireCleanOf(spec, topic),
        ...(transitions !== undefined ? { transitions } : {}),
      }),
    ]);
  }
  return { subscribes: Object.freeze(fromEntries(subEntries)), subHandlers };
};

const normalizeExpectEffects = (name: string, list: unknown): readonly ExpectedEffectSpec[] => {
  if (!isArrayOf(list)) return fail(`fixture ${name} expectEffects must be array`);
  return Object.freeze(
    list.map((e): ExpectedEffectSpec => {
      if (!isRecord(e) || typeof e["kind"] !== "string" || pickOneOf(EFFECT_KINDS, e["kind"]) === undefined)
        return fail(`fixture ${name} invalid effect kind`);
      const kind = pickOneOf(EFFECT_KINDS, e["kind"]) ?? fail(`fixture ${name} invalid effect kind`);
      const target = e["target"];
      if (target !== undefined && typeof target !== "string") return fail(`fixture ${name} target must be string`);
      return Object.freeze({
        kind,
        ...(target !== undefined ? { target: assertNonEmptyCore(target, `fixture ${name} target`) } : {}),
      });
    }),
  );
};

const normalizeFixturePrefetch = (
  name: string,
  raw: unknown,
): Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined => {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return fail(`fixture ${name} prefetched must be an object`);
  return Object.freeze(
    fromEntries(
      objectEntries(raw).map(([slot, v]): readonly [string, { readonly items: readonly JcsObject[] }] => {
        if (!isRecord(v)) return fail(`fixture ${name}.${slot} must be { items }`);
        return [
          assertNonEmptyCore(slot, `fixture ${name} slot`),
          Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcs(v["items"]), `fixture.${name}.${slot}.items`)) }),
        ];
      }),
    ),
  );
};

interface FixtureFields {
  readonly name: string;
  readonly golden: boolean;
  readonly message: string;
  readonly taint: Taint | undefined;
  readonly ts: number | undefined;
  readonly schemaVer: number | undefined;
}

const fixtureOptFields = (raw: Readonly<Record<string, unknown>>, name: string): Pick<FixtureFields, "taint" | "ts" | "schemaVer"> => {
  const taint = raw["taint"];
  if (taint !== undefined && !isTaintValue(taint)) return fail(`fixture ${name} invalid taint`);
  const ts = raw["ts"];
  if (ts !== undefined && (typeof ts !== "number" || !Number.isFinite(ts))) return fail(`fixture ${name} ts must be finite`);
  const schemaVer = raw["schemaVer"];
  if (schemaVer !== undefined && typeof schemaVer !== "number") return fail(`fixture ${name} schemaVer must be number`);
  return {
    taint: isTaintValue(taint) ? taint : undefined,
    ts: typeof ts === "number" ? ts : undefined,
    schemaVer: typeof schemaVer === "number" ? schemaVer : undefined,
  };
};

const fixtureFields = (raw: Readonly<Record<string, unknown>>): FixtureFields => {
  const name = raw["name"];
  if (typeof name !== "string") return fail("fixture name must be string");
  assertNonEmptyCore(name, "fixture name");
  const golden = raw["golden"];
  if (typeof golden !== "boolean") return fail(`fixture ${name} golden must be boolean`);
  const message = raw["message"];
  if (typeof message !== "string") return fail(`fixture ${name} message must be string`);
  return { name, golden, message, ...fixtureOptFields(raw, name) };
};

/** Fixture turn narrowed from `unknown`: the typed FixtureFactory surface already checked payload/state shapes. */
export const normalizeFixture = (raw: unknown): CellFixtureTurn => {
  if (!isRecord(raw)) return fail("fixture turn must be an object");
  const fields = fixtureFields(raw);
  const prefetched = normalizeFixturePrefetch(fields.name, raw["prefetched"]);
  return Object.freeze({
    name: fields.name,
    golden: fields.golden,
    message: assertNonEmptyCore(fields.message, `fixture ${fields.name} message`),
    state: raw["state"] === null ? null : assertStrictJcs(raw["state"]),
    payload: assertStrictJcs(raw["payload"]),
    expectEffects: normalizeExpectEffects(fields.name, raw["expectEffects"]),
    ...(fields.schemaVer !== undefined ? { schemaVer: assertPosIntCore(fields.schemaVer, `fixture ${fields.name} schemaVer`) } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(fields.taint !== undefined ? { taint: fields.taint } : {}),
    ...(fields.ts !== undefined ? { ts: fields.ts } : {}),
  });
};

const assertReady = (id: string, state: CellState): readonly CellFixtureTurn[] => {
  if (state.doc === undefined) return fail(`cell ${id} missing .doc()`);
  if (state.concurrency === undefined) return fail(`cell ${id} missing mode`);
  if (!state.hasState) return fail(`cell ${id} missing .state()`);
  if (state.fixtures === undefined) return fail(`cell ${id} missing .fixtures()`);
  if (state.messages === undefined && state.subscribes === undefined) return fail(`cell ${id} requires .messages() or .subscribes()`);
  if (state.messages !== undefined && state.handlers === undefined) return fail(`cell ${id} missing .handlers()`);
  return state.fixtures;
};

/**
 * Partition-key parity at runtime, mirroring the type-level
 * partitionKeySatisfied phase: the key must be a top-level property of the
 * state schema or of some message/subscribe payload schema. A non-object
 * schema is unprovable here and defers to the verify graph check.
 */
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
  if (provable) fail(`cell ${id} partition_by ${key} is in neither state nor any message/subscribe payload schema`);
};

const buildCellManifest = (id: string, state: CellState, schemaVer: number): CellManifest =>
  Object.freeze({
    id,
    doc: state.doc ?? "",
    schema_ver: schemaVer,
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

export const buildCellModule = (id: string, state: CellState): BuiltCellModule => {
  const fixtures = assertReady(id, state);
  assertPartitionKeySatisfied(id, state);
  const knownMsgs = new Set([...Object.keys(state.messages ?? {}), ...Object.keys(state.subscribes ?? {})]);
  const badFix = fixtures.find((fixture) => !knownMsgs.has(fixture.message));
  if (badFix !== undefined) return fail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((s) => s.fromVer),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.fromVer)),
  ];
  const schemaVer = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const staleFixture = fixtures.find((fixture) => fixture.schemaVer !== undefined && fixture.schemaVer > schemaVer);
  if (staleFixture !== undefined)
    return fail(`fixture ${id}.${staleFixture.name} schemaVer ${staleFixture.schemaVer} exceeds cell schema_ver ${schemaVer}`);
  const manifest = buildCellManifest(id, state, schemaVer);
  const dispatchMap = new Map<string, TurnHandlerFn>([...(state.handlers ?? []), ...state.subHandlers]);
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, dispatchMap),
    fixtures,
    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schemaVer, fromVer, value),
    upcastSignal: (message: string, fromVer: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schemaVer, fromVer, value),
  });
};
