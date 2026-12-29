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
  contractFail,
  fromEntries,
  isArrayOf,
  isPlainRecord,
  objectEntries,
  optBool,
  optEnum,
  optNum,
  optObj,
  optStr,
  reqBool,
  reqEnum,
  reqNonEmptyStr,
  reqNum,
  reqObjArr,
  reqObjValue,
  reqStr,
} from "@capcli/protocol";
import { type TurnHandlerFn, buildHandle } from "./cell-runtime.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, isUnknownFn } from "./fail.core.js";
import { normalizePrefetchParams } from "./prefetch-bind.core.js";
import { isSchemaNodeCarrier } from "./schema.core.js";
import { type UpcastStep, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";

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

export const normalizeLimits = (input: unknown): CellLimits => {
  const spec = reqObjValue(input, "limits");
  const turnBudget = optNum(spec, "turnBudget", { label: "turnBudget" });
  return Object.freeze({
    ...(turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(turnBudget, "turnBudget") } : {}),
  });
};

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
    : contractFail(`invalid requireRight ${label}: ${String(right)}; expected approve:|emit:|io:|view:<target>`);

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
  if (!isUnknownFn(upcastFn)) return contractFail(`message ${label} upcast must return u.from(...)`);
  const fromVer = reqNum(step, "fromVer", { fail: () => contractFail(`message ${label} upcast must return u.from(...)`) });
  return { fromVer: assertPosIntCore(fromVer, `${label} upcast fromVer`), upcast: (v) => assertStrictJcs(upcastFn(v)) };
};

const collectSignalUpcasts = (label: string, upcast: unknown): readonly UpcastStep[] => {
  if (!isUnknownFn(upcast)) return contractFail(`message ${label} upcast must be a function`);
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
  optBool(spec, "requireClean", { label: `${label} requireClean` }) ?? false;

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
    if (specObj["upcast"] !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, specObj["upcast"]));
    msgEntries.push([
      name,
      Object.freeze({
        ...manifestBaseOf(specObj, `${id}.${name}`, schema.node),
        ...(specObj["prefetch"] !== undefined ? { prefetch: normalizePrefetch(specObj["prefetch"], `${id}.${name}`) } : {}),
        ...(specObj["requireRight"] !== undefined
          ? { require_right: normalizeRequireRight(specObj["requireRight"], `${id}.${name}`) }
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
    if (!isPlainRecord(spec) || !isSchemaNodeCarrier(spec["schema"]) || !isUnknownFn(spec["handle"]))
      return contractFail(`invalid subscribe spec ${topic}`);
    const schema = spec["schema"];
    const handle = spec["handle"];
    const specObj = reqObjValue(spec, `subscribe ${topic}`);
    subHandlers.set(topic, (args) => handle(args));
    subEntries.push([topic, Object.freeze(manifestBaseOf(specObj, topic, schema.node))]);
  }
  return { subscribes: Object.freeze(fromEntries(subEntries)), subHandlers };
};

const normalizeExpectEffects = (name: string, list: unknown): readonly ExpectedEffectSpec[] => {
  if (!isArrayOf(list)) return contractFail(`fixture ${name} expectEffects must be array`);
  return Object.freeze(
    list.map((e): ExpectedEffectSpec => {
      const effect = reqObjValue(e, `fixture ${name} effect`, { fail: () => contractFail(`fixture ${name} invalid effect kind`) });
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
        return [
          assertNonEmptyCore(slot, `fixture ${name} slot`),
          Object.freeze({ items: Object.freeze(reqObjArr(slotObj, "items", { label: `fixture.${name}.${slot}.items` })) }),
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

const fixtureOptFields = (raw: JcsObject, name: string): Pick<FixtureFields, "taint" | "ts" | "schemaVer"> => ({
  taint: optEnum(raw, "taint", TAINT_VALUES, { fail: () => contractFail(`fixture ${name} invalid taint`) }),
  ts: optNum(raw, "ts", { label: `fixture ${name} ts` }),
  schemaVer: optNum(raw, "schemaVer", { label: `fixture ${name} schemaVer` }),
});

const fixtureFields = (raw: JcsObject): FixtureFields => {
  const name = assertNonEmptyCore(reqNonEmptyStr(raw, "name", { label: "fixture name" }), "fixture name");
  const golden = reqBool(raw, "golden", { label: `fixture ${name} golden` });
  const message = reqStr(raw, "message", { label: `fixture ${name} message` });
  return { name, golden, message, ...fixtureOptFields(raw, name) };
};

export const normalizeFixture = (raw: unknown): CellFixtureTurn => {
  const rawObj = reqObjValue(raw, "fixture turn");
  const fields = fixtureFields(rawObj);
  const prefetched = normalizeFixturePrefetch(fields.name, rawObj);
  return Object.freeze({
    name: fields.name,
    golden: fields.golden,
    message: assertNonEmptyCore(fields.message, `fixture ${fields.name} message`),
    state: rawObj["state"] === null ? null : assertStrictJcs(rawObj["state"]),
    payload: assertStrictJcs(rawObj["payload"]),
    expectEffects: normalizeExpectEffects(fields.name, rawObj["expectEffects"]),
    ...(fields.schemaVer !== undefined ? { schemaVer: assertPosIntCore(fields.schemaVer, `fixture ${fields.name} schemaVer`) } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(fields.taint !== undefined ? { taint: fields.taint } : {}),
    ...(fields.ts !== undefined ? { ts: fields.ts } : {}),
  });
};

const assertReady = (id: string, state: CellState): readonly CellFixtureTurn[] => {
  if (state.doc === undefined) return contractFail(`cell ${id} missing .doc()`);
  if (state.concurrency === undefined) return contractFail(`cell ${id} missing mode`);
  if (!state.hasState) return contractFail(`cell ${id} missing .state()`);
  if (state.fixtures === undefined) return contractFail(`cell ${id} missing .fixtures()`);
  if (state.messages === undefined && state.subscribes === undefined)
    return contractFail(`cell ${id} requires .messages() or .subscribes()`);
  if (state.messages !== undefined && state.handlers === undefined) return contractFail(`cell ${id} missing .handlers()`);
  return state.fixtures;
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
  if (badFix !== undefined) return contractFail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((s) => s.fromVer),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.fromVer)),
  ];
  const schemaVer = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const staleFixture = fixtures.find((fixture) => fixture.schemaVer !== undefined && fixture.schemaVer > schemaVer);
  if (staleFixture !== undefined)
    return contractFail(`fixture ${id}.${staleFixture.name} schemaVer ${staleFixture.schemaVer} exceeds cell schema_ver ${schemaVer}`);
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
