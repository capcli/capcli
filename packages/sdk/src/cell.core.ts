import {
  type BuiltCellModule,
  type CellAwaitIoOptions,
  type CellAwaitSendOptions,
  type CellConcurrency,
  type CellContext,
  type CellFixtureTurn,
  type CellLifecycle,
  type CellLimits,
  type CellManifest,
  type CellMessageManifest,
  type CellSendOptions,
  type CellSubscribeManifest,
  type CellViewSlot,
  type Effect,
  type EffectLike,
  type ExpectedEffectSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type PrefetchBindingSpec,
  type SchemaDef,
  type SignalPrecondition,
  type Taint,
  type TransitionPair,
  type TurnContextWire,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  type UpcastStepFn,
  type ViewFenceSpec,
  type ViewFenceWindow,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import type { CellBuildPhase, EmptyViews, InitialCellPhase, MessageUpcastStep } from "./builder.phase.types";
import type { CellBuilder, CellLimitsInput, CellModeOptions, StateConfigBuilder } from "./builder.types";
import { deriveTurnUuidCore } from "./hmac.core";
import { assertStrictJcsCore, isJcsObjectValueCore } from "./jcs.core";
import { immutablePropCore } from "./resource.core";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore } from "./schema.core";

type HandlerFn = (input: never) => unknown;

interface UpcastStep {
  readonly fromVer: number;
  readonly upcast: UpcastStepFn;
}
interface StateCfg {
  readonly indexes: readonly (string | readonly string[])[];
  readonly upcasts: readonly UpcastStep[];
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
  readonly handlers?: ReadonlyMap<string, HandlerFn>;
  readonly subscribes?: Readonly<Record<string, CellSubscribeManifest>>;
  readonly subHandlers: ReadonlyMap<string, HandlerFn>;
  readonly fixtures?: readonly CellFixtureTurn[];
}

const EFFECT_KINDS = new Set<string>(["Mutate", "Send", "Cancel", "Io", "Fail"]);
const TAINT_SET = new Set<string>(["clean", "untrusted"]);
const MAX_ATTEMPTS_MODES = new Set<string>(["pause", "dlq"]);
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
const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};
const once = <T>(curr: T | undefined, label: string, next: T): T => (curr === undefined ? next : fail(`${label} already configured`));
const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && TAINT_SET.has(v);
const reqObj = (v: JcsValue | undefined, label: string): JcsObject => (isJcsObjectValueCore(v) ? v : fail(`${label} must be object`));
const reqStr = (rec: JcsObject, k: string, label: string): string =>
  typeof rec[k] === "string" ? rec[k] : fail(`${label}.${k} must be string`);
const reqNum = (rec: JcsObject, k: string, label: string): number =>
  typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : fail(`${label}.${k} must be finite number`);
const optStr = (rec: JcsObject, k: string, label: string): string | undefined => (rec[k] === undefined ? undefined : reqStr(rec, k, label));
const optStrArr = (rec: JcsObject, k: string, label: string): readonly string[] | undefined => {
  const v = rec[k];
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every((x): x is string => typeof x === "string") ? v : fail(`${label}.${k} must be string[]`);
};
const reqArrObj = (v: JcsValue | undefined, label: string): readonly JcsObject[] =>
  Array.isArray(v) ? v.map((item) => reqObj(item, `${label}[]`)) : fail(`${label} must be array`);
const parseWindow = (raw: JcsValue | undefined, label: string): ViewFenceWindow | undefined => {
  if (raw === undefined) return undefined;
  const w = reqObj(raw, label);
  const key_cell = optStr(w, "key_cell", label);
  const after_key = optStr(w, "after_key", label);
  const cut_key = optStr(w, "cut_key", label);
  const fields = optStrArr(w, "fields", label);
  return Object.freeze({
    ...(key_cell !== undefined ? { key_cell } : {}),
    ...(after_key !== undefined ? { after_key } : {}),
    ...(cut_key !== undefined ? { cut_key } : {}),
    ...(fields !== undefined ? { fields } : {}),
  });
};
const cleanPrecondition = (p: SignalPrecondition): SignalPrecondition => {
  if (p.expected_epoch !== undefined && (!Number.isInteger(p.expected_epoch) || p.expected_epoch < 0))
    return fail("expected_epoch must be non-negative int");
  const vf =
    p.view_fence !== undefined
      ? Object.freeze({
          view_id: assertNonEmptyCore(p.view_fence.view_id, "view_fence.view_id"),
          params: reqObj(assertStrictJcsCore(p.view_fence.params), "view_fence.params"),
          expected_result_sha256: assertNonEmptyCore(p.view_fence.expected_result_sha256, "view_fence.expected_result_sha256"),
          ...(p.view_fence.window !== undefined
            ? { window: parseWindow(assertStrictJcsCore(p.view_fence.window), "view_fence.window") }
            : {}),
        })
      : undefined;
  return Object.freeze({
    ...(p.expected_epoch !== undefined ? { expected_epoch: p.expected_epoch } : {}),
    ...(vf !== undefined ? { view_fence: vf } : {}),
  });
};
const parseTurnContext = (raw: JcsValue | undefined): TurnContextWire => {
  const c = reqObj(raw, "ctx");
  const taint = c["taint"];
  if (!isTaint(taint)) return fail("ctx.taint must be clean or untrusted");
  return {
    ts: reqNum(c, "ts", "ctx"),
    scope_key: reqStr(c, "scope_key", "ctx"),
    taint,
    corr_id: reqStr(c, "corr_id", "ctx"),
    epoch: reqNum(c, "epoch", "ctx"),
    partition_key: reqStr(c, "partition_key", "ctx"),
    permit_id: reqStr(c, "permit_id", "ctx"),
    signal_id: reqStr(c, "signal_id", "ctx"),
  };
};
const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
  const obj = reqObj(raw, "turn input");
  if (!("state" in obj) || !("payload" in obj)) return fail("turn input missing state or payload");
  const prefetched_views = Object.fromEntries(
    Object.entries(reqObj(obj["prefetched_views"], "prefetched_views")).map(([slot, v]): readonly [string, TurnViewData] => {
      const entry = reqObj(v, `prefetched_views.${slot}`);
      const window = parseWindow(entry["window"], `prefetched_views.${slot}.window`);
      return [
        slot,
        {
          items: reqArrObj(entry["items"], `prefetched_views.${slot}.items`),
          result_sha256: reqStr(entry, "result_sha256", slot),
          view_id: reqStr(entry, "view_id", slot),
          params: reqObj(entry["params"], `${slot}.params`),
          ...(window !== undefined ? { window } : {}),
        },
      ];
    }),
  );
  return {
    state: obj["state"] ?? null,
    message: reqStr(obj, "message", "turn input"),
    payload: obj["payload"] ?? null,
    prefetched_views,
    ctx: parseTurnContext(obj["ctx"]),
  };
};
const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
  const obj = reqObj(raw, "upcast input");
  const kind = obj["kind"];
  if (kind !== "state" && kind !== "signal") return fail("upcast kind must be state or signal");
  const from_ver = assertPosIntCore(reqNum(obj, "from_ver", "upcast"), "from_ver");
  const to_ver = assertPosIntCore(reqNum(obj, "to_ver", "upcast"), "to_ver");
  if (to_ver < from_ver) return fail("upcast to_ver < from_ver");
  const message = optStr(obj, "message", "upcast");
  if (kind === "signal" && (message === undefined || message.length === 0)) return fail("signal upcast requires message");
  if (!("value" in obj)) return fail("upcast input missing value");
  return { kind, from_ver, to_ver, value: obj["value"] ?? null, ...(message !== undefined ? { message } : {}) };
};
const finalizeSteps = (steps: readonly UpcastStep[], label: string): readonly UpcastStep[] => {
  const seen = new Set<number>();
  for (const s of steps) {
    if (seen.has(s.fromVer)) return fail(`duplicate ${label} upcast fromVer ${s.fromVer}`);
    seen.add(s.fromVer);
  }
  return Object.freeze([...steps].sort((a, b) => a.fromVer - b.fromVer));
};
const runUpcastChain = (steps: readonly UpcastStep[], schemaVer: number, fromVer: number, value: JcsValue): JcsValue => {
  if (!Number.isInteger(fromVer) || fromVer < 1 || fromVer > schemaVer)
    throw createCapcliError(
      "E_SCHEMA_DRIFT",
      `invalid upcast fromVer ${fromVer} for schema_ver ${schemaVer}`,
      "caller",
      fromVer,
      schemaVer,
    );
  return steps.reduce((curr, step) => (step.fromVer >= fromVer ? step.upcast(curr) : curr), assertStrictJcsCore(value));
};
const makeUpcastFrom = (steps: UpcastStep[]) => {
  const from = <TOld>(fromVer: number, schema: SchemaDef<TOld>, fn: HandlerFn): MessageUpcastStep => {
    assertPosIntCore(fromVer, "upcast fromVer");
    if (!schema?.node || typeof fn !== "function") return fail("upcast requires SchemaDef and function");
    const upcast: UpcastStepFn = (value) => assertStrictJcsCore(Reflect.apply(fn, undefined, [value]));
    steps.push({ fromVer, upcast });
    return Object.freeze({ fromVer, schema: { node: schema.node }, upcast, from });
  };
  return from;
};
const normalizeLifecycle = (opts?: CellModeOptions): CellLifecycle =>
  opts?.lifecycle === "ephemeral"
    ? Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? Object.freeze({ mode: "ephemeral", ttl_ms: opts.ttlMs })
      : fail("ephemeral ttlMs must be > 0")
    : Object.freeze({ mode: "permanent" });
const normalizeLimits = (input: CellLimitsInput): CellLimits => {
  if (input.onMaxAttempts !== undefined && !MAX_ATTEMPTS_MODES.has(input.onMaxAttempts))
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
      ? Object.freeze(fields.map((f) => assertNonEmptyCore(f, "index field")))
      : fail("compound index must be non-empty");
const normalizeFixture = (raw: CellFixtureTurn): CellFixtureTurn => {
  assertNonEmptyCore(raw.name, "fixture name");
  if (typeof raw.golden !== "boolean") return fail(`fixture ${raw.name} golden must be boolean`);
  if (!Array.isArray(raw.expectEffects)) return fail(`fixture ${raw.name} expectEffects must be array`);
  if (raw.taint !== undefined && !TAINT_SET.has(raw.taint)) return fail(`fixture ${raw.name} invalid taint`);
  if (raw.ts !== undefined && !Number.isFinite(raw.ts)) return fail(`fixture ${raw.name} ts must be finite`);
  const expectEffects = Object.freeze(
    raw.expectEffects.map(
      (e): ExpectedEffectSpec =>
        EFFECT_KINDS.has(e.kind)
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
const flattenEffects = (raw: readonly EffectLike[] | object): readonly Effect[] => {
  if (!Array.isArray(raw))
    return fail(
      "then" in raw && typeof raw.then === "function"
        ? "cell handlers must be synchronous and pure"
        : "cell handler must return EffectLike[]",
    );
  const out: Effect[] = [];
  for (const item of raw) {
    if (!item) continue;
    if (Array.isArray(item)) {
      for (const n of item) {
        if (typeof n !== "object" || n === null || !("kind" in n) || !EFFECT_KINDS.has(n.kind)) return fail("invalid nested effect");
        out.push(n);
      }
      continue;
    }
    if (typeof item !== "object" || !("kind" in item) || !EFFECT_KINDS.has(item.kind)) return fail("invalid effect");
    out.push(item);
  }
  return Object.freeze(out);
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
const buildHandle =
  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, HandlerFn>, sha256: (data: string) => string) =>
  (input: TurnInputEnvelope): TurnOutputEnvelope => {
    const fn = dispatchMap.get(input.message);
    if (fn === undefined) return fail(`unknown message ${input.message} on ${manifest.id}`);
    const logs: string[] = [];
    let seq = 0;
    const routeSelf = (target: string): string => {
      if (manifest.concurrency.mode !== "partitioned" || input.ctx.partition_key.length === 0) return target;
      const parsed = parseSignalTarget(target);
      return parsed.kind === "cell" && parsed.cellId === manifest.id && parsed.partitionKey === undefined
        ? `${parsed.cellId}:${input.ctx.partition_key}.${parsed.msgName}`
        : target;
    };
    const makeSend = (target: string, payload: JcsValue | object, opts?: CellSendOptions): Effect => {
      let resolved = target;
      if (opts?.partitionKey !== undefined) {
        const parsed = parseSignalTarget(target);
        if (parsed.kind !== "cell" || parsed.partitionKey !== undefined) return fail(`invalid partitionKey override for ${target}`);
        resolved = `${parsed.cellId}:${assertNonEmptyCore(opts.partitionKey, "send partitionKey")}.${parsed.msgName}`;
      }
      parseSignalTarget(resolved);
      if (opts?.deliverAt !== undefined && !Number.isFinite(opts.deliverAt)) return fail("deliverAt must be finite");
      return Object.freeze({
        kind: "Send",
        target: resolved,
        payload: assertStrictJcsCore(payload),
        ...(opts?.deliverAt !== undefined ? { deliver_at: opts.deliverAt } : {}),
        ...(opts?.replyTo !== undefined ? { reply_to: routeSelf(opts.replyTo) } : {}),
        ...(opts?.cancelKey !== undefined ? { cancel_key: assertNonEmptyCore(opts.cancelKey, "cancelKey") } : {}),
        ...(opts?.dedupKey !== undefined ? { dedup_key: assertNonEmptyCore(opts.dedupKey, "dedupKey") } : {}),
        ...(opts?.precondition !== undefined ? { precondition: cleanPrecondition(opts.precondition) } : {}),
      });
    };
    const ctx: CellContext = Object.freeze({
      ts: input.ctx.ts,
      scopeKey: input.ctx.scope_key,
      taint: input.ctx.taint,
      corrId: input.ctx.corr_id,
      epoch: input.ctx.epoch,
      partitionKey: input.ctx.partition_key,
      uuid: () => deriveTurnUuidCore(input.ctx.permit_id, input.ctx.signal_id, seq++, sha256),
      log: (message: string) => {
        logs.push(String(message));
      },
      self: <TMsg extends string>(msg: TMsg): `${string}.${TMsg}` => `${manifest.id}.${msg}`,
      mutate: (nextState: JcsValue | object) =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot mutate")
          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcsCore(nextState) }),
      delete: () =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot delete")
          : Object.freeze({ kind: "Mutate", mode: "delete" }),
      send: makeSend,
      cancel: (cancelKey: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "cancel_key", match_value: assertNonEmptyCore(cancelKey, "cancelKey") }),
      cancelSelfCorr: (corrId?: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "corr_id", match_value: assertNonEmptyCore(corrId ?? input.ctx.corr_id, "corrId") }),
      io: (resourceId: string, op: string, request: JcsValue | object, replyTo: string) =>
        Object.freeze({
          kind: "Io",
          resource_id: assertSafeEntityIdCore(resourceId, "io resourceId"),
          op: assertSafeEntityIdCore(op, "io op"),
          request: assertStrictJcsCore(request),
          reply_to: routeSelf(replyTo),
        }),
      fail: (reason: string) => Object.freeze({ kind: "Fail", terminal_reason: assertNonEmptyCore(reason, "fail reason") }),
      awaitTimeout: (slot: string, delayMs: number, onTimeout: string, payload: JcsValue) =>
        Number.isFinite(delayMs) && delayMs >= 0
          ? Object.freeze([makeSend(routeSelf(onTimeout), payload, { deliverAt: input.ctx.ts + delayMs, cancelKey: slot })])
          : fail("timeout delayMs must be >= 0"),
      awaitIo: (resourceId: string, op: string, request: JcsValue | object, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
        Object.freeze([
          ctx.io(resourceId, op, request, opts.replyTo),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
            : []),
        ]),
      awaitSend: (target: string, payload: JcsValue | object, opts: CellAwaitSendOptions<`${string}.${string}`>) =>
        Object.freeze([
          makeSend(target, payload, opts),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
            : []),
        ]),
    });
    const views = Object.freeze(
      Object.fromEntries(
        Object.entries(input.prefetched_views).map(([slot, data]): readonly [string, CellViewSlot] => [
          slot,
          Object.freeze({
            items: Object.freeze(data.items),
            fence: (): ViewFenceSpec =>
              Object.freeze({
                view_id: data.view_id,
                params: data.params,
                expected_result_sha256: data.result_sha256,
                ...(data.window !== undefined ? { window: data.window } : {}),
              }),
          }),
        ]),
      ),
    );
    const effects = flattenEffects(
      Reflect.apply(fn, undefined, [Object.freeze({ state: input.state, payload: input.payload, views, ctx })]),
    );
    return Object.freeze({ effects, logs: Object.freeze(logs) });
  };
const buildModule = (id: string, state: CellState, sha256: (data: string) => string): BuiltCellModule => {
  if (state.doc === undefined) return fail(`cell ${id} missing .doc()`);
  if (state.concurrency === undefined) return fail(`cell ${id} missing mode`);
  if (!state.hasState) return fail(`cell ${id} missing .state()`);
  if (state.fixtures === undefined) return fail(`cell ${id} missing .fixtures()`);
  if (state.messages === undefined && state.subscribes === undefined) return fail(`cell ${id} requires .messages() or .subscribes()`);
  if (state.messages !== undefined && state.handlers === undefined) return fail(`cell ${id} missing .handlers()`);
  const knownMsgs = new Set([...Object.keys(state.messages ?? {}), ...Object.keys(state.subscribes ?? {})]);
  const badFix = state.fixtures.find((f) => !knownMsgs.has(f.message));
  if (badFix !== undefined) return fail(`fixture ${id}.${badFix.name} targets unknown message ${badFix.message}`);
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((s) => s.fromVer),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((s) => s.fromVer)),
  ];
  const schema_ver = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const manifest: CellManifest = Object.freeze({
    id,
    doc: state.doc,
    schema_ver,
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
  const dispatchMap = new Map<string, HandlerFn>([...(state.handlers ?? []), ...state.subHandlers]);
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, dispatchMap, sha256),
    fixtures: state.fixtures,
    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schema_ver, fromVer, value),
    upcastSignal: (message: string, fromVer: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schema_ver, fromVer, value),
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
    state: immutablePropCore((schema: SchemaDef, configure?: HandlerFn) => {
      if (state.concurrency === undefined) return fail("call mode before .state()");
      if (state.hasState) return fail("state already configured");
      if (!schema?.node) return fail("state requires SchemaDef");
      const init = makeStateBuilder({ indexes: Object.freeze([]), upcasts: Object.freeze([]) });
      const nextObj: object = configure !== undefined ? Reflect.apply(configure, undefined, [init]) : init;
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
              readonly upcast?: HandlerFn;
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
    handlers: immutablePropCore((handlers: Readonly<Record<string, HandlerFn>>) => {
      if (state.messages === undefined) return fail("call .messages() before .handlers()");
      if (state.handlers !== undefined) return fail("handlers already configured");
      const msgKeys = Object.keys(state.messages);
      const hEntries = Object.entries(handlers);
      const map = new Map<string, HandlerFn>(
        hEntries.map(([k, v]): readonly [string, HandlerFn] =>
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
              readonly handle: HandlerFn;
            }
          >
        >,
      ) => {
        if (!state.hasState) return fail("call .state() before .subscribes()");
        if (state.subscribes !== undefined) return fail("subscribes already configured");
        const entries = Object.entries(subs);
        if (entries.length === 0) return fail("subscribes must be non-empty");
        const subHandlers = new Map<string, HandlerFn>();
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
    fixtures: immutablePropCore((fn: HandlerFn) => {
      if (!state.hasState) return fail("call .state() before .fixtures()");
      if (state.fixtures !== undefined) return fail("fixtures already configured");
      const rawList: CellFixtureTurn[] = Reflect.apply(fn, undefined, [Object.freeze({ turn: normalizeFixture })]);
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
export function executeWorkerTurnCore(cellModule: BuiltCellModule, input: JcsValue): TurnOutputEnvelope {
  const out = cellModule.handle(parseTurnInput(input));
  return typeof out === "object" && out !== null && Array.isArray(out.effects) && Array.isArray(out.logs)
    ? out
    : fail("corrupt TurnOutputEnvelope");
}
export function executeWorkerUpcastCore(cellModule: BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
  const input = parseUpcastInput(raw);
  if (input.to_ver !== cellModule.manifest.schema_ver)
    throw createCapcliError(
      "E_SCHEMA_DRIFT",
      `upcast to_ver ${input.to_ver} != schema_ver ${cellModule.manifest.schema_ver}`,
      "caller",
      input.to_ver,
      cellModule.manifest.schema_ver,
    );
  if (input.from_ver === input.to_ver) return { value: assertStrictJcsCore(input.value) };
  if (input.kind === "state")
    return { value: assertStrictJcsCore(cellModule.upcastState ? cellModule.upcastState(input.from_ver, input.value) : input.value) };
  return {
    value: assertStrictJcsCore(
      cellModule.upcastSignal ? cellModule.upcastSignal(input.message ?? "", input.from_ver, input.value) : input.value,
    ),
  };
}
