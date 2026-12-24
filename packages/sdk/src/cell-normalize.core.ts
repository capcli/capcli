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
  type SchemaDef,
  TAINT_VALUES,
  type TransitionPair,
  assertStrictJcs,
  fromEntries,
  isArrayOf,
  objectEntries,
  pickOneOf,
} from "@capcli/protocol";
import type { CellLimitsInput } from "./builder.types.js";
import { type HandlerFnT, type TurnRuntimeSink, buildHandle, reqArrObj } from "./cell-runtime.core.js";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, fail } from "./fail.core.js";
import { probePrefetchParamsCore } from "./prefetch-probe.core.js";
import { type UpcastStep, finalizeSteps, runUpcastChain } from "./upcast.core.js";

export interface StateCfg {
  readonly indexes: readonly (string | readonly string[])[];
  readonly upcasts: readonly { readonly fromVer: number; readonly upcast: (value: JcsValue) => JcsValue }[];
}

export interface CellState {
  readonly doc?: string;
  readonly summary?: string;
  readonly supersedes?: string;
  readonly retired: boolean;
  readonly limits: CellLimits;
  readonly rights: readonly string[];
  readonly concurrency?: CellConcurrency;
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

const isEffectKind = (k: string): k is ExpectedEffectSpec["kind"] => pickOneOf(EFFECT_KINDS, k) !== undefined;
const isTaintValue = (v: JcsValue | undefined): v is "clean" | "untrusted" =>
  typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;

export const normalizeLimits = (input: CellLimitsInput): CellLimits =>
  Object.freeze({
    ...(input.turnBudget !== undefined ? { turn_budget_ceiling: assertPosIntCore(input.turnBudget, "turnBudget") } : {}),
  });

export const normalizeTransitions = (
  pairs: readonly TransitionPair[] | undefined,
  label: string,
): readonly TransitionPair[] | undefined => {
  if (pairs === undefined) return undefined;
  if (!isArrayOf(pairs)) return fail(`${label} transitions must be array`);
  return Object.freeze(
    pairs.map(
      ([from, to]): TransitionPair => [
        assertNonEmptyCore(from, `${label} transition from`),
        assertNonEmptyCore(to, `${label} transition to`),
      ],
    ),
  );
};

export const normalizePrefetch = (views: object, label: string): Readonly<Record<string, PrefetchBindingSpec>> =>
  Object.freeze(
    fromEntries(
      objectEntries(views).map(([slot, entry]): readonly [string, PrefetchBindingSpec] => {
        assertNonEmptyCore(slot, `${label} prefetch slot`);
        if (!isArrayOf(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "function")
          return fail(`invalid prefetch binding ${label}.${slot}`);
        const viewId = assertSafeEntityIdCore(entry[0], `${label}.${slot} view_id`);
        const params = probePrefetchParamsCore(entry[1], `${label}.${slot}`);
        return [slot, Object.freeze({ view_id: viewId, params })];
      }),
    ),
  );

const RIGHT_RE = /^(emit|io|view):[A-Za-z0-9_*-]+(\.[A-Za-z0-9_*-]+)*$/;
const REQUIRE_RIGHT_RE = /^(approve|emit|io|view):[A-Za-z0-9_-]+(\.[A-Za-z0-9_*-]+)*$/;

export const normalizeRights = (rights: readonly string[]): readonly string[] =>
  Object.freeze([
    ...new Set(
      rights.map((r) =>
        typeof r === "string" && RIGHT_RE.test(r) ? r : fail(`invalid cell right ${String(r)}; expected emit:|io:|view:<target>`),
      ),
    ),
  ]);

export const normalizeRequireRight = (right: string, label: string): string =>
  typeof right === "string" && REQUIRE_RIGHT_RE.test(right)
    ? right
    : fail(`invalid require_right ${label}: ${String(right)}; expected approve:|emit:|io:|view:<target>`);

export const normalizeIndex = (fields: string | readonly string[]): string | readonly string[] => {
  if (typeof fields === "string") return assertNonEmptyCore(fields, "index field");
  if (!isArrayOf(fields) || fields.length === 0) return fail("compound index must be non-empty");
  return Object.freeze(fields.map((field) => assertNonEmptyCore(field, "index field")));
};

const normalizeExpectEffects = (name: string, list: readonly ExpectedEffectSpec[]): readonly ExpectedEffectSpec[] =>
  Object.freeze(
    list.map((e): ExpectedEffectSpec => {
      if (!isEffectKind(e.kind)) return fail(`fixture ${name} invalid effect kind`);
      return Object.freeze({
        kind: e.kind,
        ...(e.target !== undefined ? { target: assertNonEmptyCore(e.target, `fixture ${name} target`) } : {}),
      });
    }),
  );

const normalizeFixturePrefetch = (
  name: string,
  raw: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
): Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined =>
  raw === undefined
    ? undefined
    : Object.freeze(
        fromEntries(
          objectEntries(raw).map(([slot, v]): readonly [string, { readonly items: readonly JcsObject[] }] => [
            assertNonEmptyCore(slot, `fixture ${name} slot`),
            Object.freeze({ items: Object.freeze(reqArrObj(assertStrictJcs(v.items), `fixture.${name}.${slot}.items`)) }),
          ]),
        ),
      );

export const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
  assertNonEmptyCore(raw.name, "fixture name");
  if (typeof raw.golden !== "boolean") return fail(`fixture ${raw.name} golden must be boolean`);
  if (!isArrayOf(raw.expectEffects)) return fail(`fixture ${raw.name} expectEffects must be array`);
  if (raw.taint !== undefined && !isTaintValue(raw.taint)) return fail(`fixture ${raw.name} invalid taint`);
  if (raw.ts !== undefined && !Number.isFinite(raw.ts)) return fail(`fixture ${raw.name} ts must be finite`);
  const prefetched = normalizeFixturePrefetch(raw.name, raw.prefetched);
  return Object.freeze({
    name: raw.name,
    golden: raw.golden,
    message: assertNonEmptyCore(raw.message, `fixture ${raw.name} message`),
    state: raw.state === null ? null : assertStrictJcs(raw.state),
    payload: assertStrictJcs(raw.payload),
    expectEffects: normalizeExpectEffects(raw.name, raw.expectEffects),
    ...(raw.schemaVer !== undefined ? { schemaVer: assertPosIntCore(raw.schemaVer, `fixture ${raw.name} schemaVer`) } : {}),
    ...(prefetched !== undefined ? { prefetched } : {}),
    ...(raw.taint !== undefined ? { taint: raw.taint } : {}),
    ...(raw.ts !== undefined ? { ts: raw.ts } : {}),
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
  });

export const buildCellModule = (
  id: string,
  state: CellState,
  sha256: (data: string) => string,
  createSink: () => TurnRuntimeSink,
): BuiltCellModule => {
  const fixtures = assertReady(id, state);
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
  const dispatchMap = new Map<string, HandlerFnT>([...(state.handlers ?? []), ...state.subHandlers]);
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, dispatchMap, sha256, createSink),
    fixtures,
    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schemaVer, fromVer, value),
    upcastSignal: (message: string, fromVer: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schemaVer, fromVer, value),
  });
};
