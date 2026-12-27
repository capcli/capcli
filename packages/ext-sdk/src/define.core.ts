import {
  DiagCode,
  EXTERNAL_VIEW_TAINT_POLICIES,
  type ExternalViewSpec,
  type JcsObject,
  type JournalOutcome,
  type LogMode,
  type SchemaMetaMap,
  type SchemaNode,
  type TaintPolicy,
  assertEntityId,
  createCapcliError,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  objectEntries,
  pickOneOf,
  unwrapSchema,
} from "@capcli/protocol";
import type {
  BatchArg,
  BundleChangeArg,
  CheckpointArg,
  ContractViewDef,
  ErasedLifecycle,
  ExtKind,
  FromContractOptions,
  InitialSinkPhase,
  InitialViewPhase,
  PoisonMode,
  RebuildArg,
  ResolvedLimits,
  ResolvedSource,
  ResolvedViewDef,
  ShutdownArg,
  SinkExtensionBuilder,
  SinkExtensionSpec,
  SourceInput,
  StartFrom,
  ViewExtensionBuilder,
  ViewExtensionSpec,
  ViewLimitsInput,
} from "./ext.types.js";

const fail = (remedy: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "caller" });
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !isArrayOf(value);

const JOURNAL_OUTCOMES: readonly JournalOutcome[] = [
  "committed",
  "denied",
  "cell_fault",
  "engine_fault",
  "cancelled",
  "cancelled_revoked",
  "dlq",
  "expired",
  "ambiguous",
];

const POISON_MODES: readonly PoisonMode[] = ["retry", "quarantine", "halt"];
const START_FROM: readonly StartFrom[] = ["beginning", "latest"];
const LOG_MODES: readonly LogMode[] = ["state", "history"];

const assertClosed = (obj: Readonly<Record<string, unknown>>, keys: readonly string[], label: string): void => {
  for (const key of Object.keys(obj)) if (!keys.includes(key)) fail(`${label} has unknown key ${key}`);
};

const nonEmptyString = (value: unknown, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : fail(`${label} must be a non-empty string`);

const positiveInt = (value: unknown, label: string): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fail(`${label} must be a positive integer`);

const optionalPositiveInt = (value: unknown, label: string): number | undefined =>
  value === undefined ? undefined : positiveInt(value, label);

const stringArray = (value: unknown, label: string): readonly string[] => {
  if (!isArrayOf(value)) return fail(`${label} must be an array of strings`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) return fail(`${label} must be an array of non-empty strings`);
    if (out.includes(item)) return fail(`${label} must not contain duplicates`);
    out.push(item);
  }
  return Object.freeze(out);
};

interface SecretFrame {
  readonly node: SchemaNode;
  readonly path: string;
}

const secretPaths = (node: SchemaNode, path: string): readonly string[] => {
  const found: string[] = [];
  const stack: SecretFrame[] = [{ node, path }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    if (frame.node.meta.secret === true) found.push(frame.path);
    const unwrapped = unwrapSchema(frame.node);
    if (unwrapped !== frame.node) {
      stack.push({ node: unwrapped, path: frame.path });
      continue;
    }
    if (frame.node.kind === "object") {
      const props = objectEntries(frame.node.properties);
      for (let index = props.length - 1; index >= 0; index -= 1) {
        const entry = props[index];
        if (entry !== undefined) stack.push({ node: entry[1], path: `${frame.path}.${entry[0]}` });
      }
    } else if (frame.node.kind === "array") {
      stack.push({ node: frame.node.items, path: `${frame.path}[]` });
    }
  }
  return found;
};

const assertNoSecret = (node: SchemaNode, label: string): void => {
  const paths = secretPaths(node, label);
  if (paths.length > 0) fail(`${paths[0]} is secret; extension views must not carry secret fields in params or row`);
};

const isSchemaNode = (value: unknown): value is SchemaNode =>
  isRecord(value) && typeof value["kind"] === "string" && isRecord(value["meta"]);

const objectNodeOf = (node: SchemaNode, label: string): SchemaNode => {
  if (unwrapSchema(node).kind !== "object") return fail(`${label} must be an object schema`);
  assertNoSecret(node, label);
  return node;
};

const schemaNodeOfDef = (value: unknown, label: string): SchemaNode => {
  if (!isRecord(value) || !isSchemaNode(value["node"])) return fail(`${label} requires a SchemaDef from s.object(...)`);
  return objectNodeOf(value["node"], label);
};

const rowPropertyNames = (node: SchemaNode): readonly string[] => {
  const unwrapped = unwrapSchema(node);
  return unwrapped.kind === "object" ? Object.keys(unwrapped.properties) : [];
};

type ErasedQuery = ResolvedViewDef["query"];
type ErasedCursorOf = (row: JcsObject) => string;

const isErasedQuery = (value: unknown): value is ErasedQuery => typeof value === "function";
const isErasedCursorOf = (value: unknown): value is ErasedCursorOf => typeof value === "function";

interface BuilderState {
  readonly kind: ExtKind;
  readonly id: string;
  readonly doc?: string | undefined;
  readonly mode?: LogMode | undefined;
  readonly source?: SourceInput | undefined;
  readonly limits?: ViewLimitsInput | undefined;
  readonly lifecycle?: Readonly<Record<string, unknown>> | undefined;
  readonly views?: Readonly<Record<string, unknown>> | undefined;
}

interface BuilderCore {
  readonly doc: (text: string) => BuilderCore;
  readonly mode: (mode: LogMode) => BuilderCore;
  readonly source: (input: SourceInput) => BuilderCore;
  readonly limits: (limits: ViewLimitsInput) => BuilderCore;
  readonly lifecycle: (input: Readonly<Record<string, unknown>>) => BuilderCore;
  readonly views: (
    views: Readonly<Record<string, unknown>> | ((define: (def: unknown) => unknown) => Readonly<Record<string, unknown>>),
  ) => BuilderCore;
  readonly build: () => ViewExtensionSpec<string, unknown> | SinkExtensionSpec<string, unknown>;
}

interface PoisonResolution {
  readonly poison: PoisonMode;
  readonly maxRetriesRaw: unknown;
}

const resolvePoison = (state: BuilderState, raw: Readonly<Record<string, unknown>>): PoisonResolution => {
  const poisonRaw = raw["poison"];
  let poison: PoisonMode | undefined;
  if (poisonRaw === undefined) poison = "quarantine";
  else if (typeof poisonRaw === "string") poison = pickOneOf(POISON_MODES, poisonRaw);
  if (poison === undefined) return fail(`extension ${state.id} source.poison must be retry, quarantine, or halt`);
  const maxRetriesRaw = raw["maxRetries"];
  if (poison === "retry" && maxRetriesRaw === undefined) return fail(`extension ${state.id} source.poison retry requires maxRetries`);
  if (poison !== "retry" && maxRetriesRaw !== undefined)
    return fail(`extension ${state.id} source.maxRetries is only allowed with poison retry`);
  return { poison, maxRetriesRaw };
};

const resolveOutcomes = (state: BuilderState, raw: Readonly<Record<string, unknown>>): readonly JournalOutcome[] => {
  const outcomesRaw = raw["outcomes"];
  if (outcomesRaw === undefined) return Object.freeze<readonly JournalOutcome[]>(["committed"]);
  if (!isArrayOf(outcomesRaw) || outcomesRaw.length === 0) return fail(`extension ${state.id} source.outcomes must be a non-empty array`);
  const outcomes: JournalOutcome[] = [];
  for (const item of outcomesRaw) {
    const hit = typeof item === "string" ? pickOneOf(JOURNAL_OUTCOMES, item) : undefined;
    if (hit === undefined) return fail(`extension ${state.id} source.outcomes contains an unknown outcome`);
    if (outcomes.includes(hit)) return fail(`extension ${state.id} source.outcomes must not contain duplicates`);
    outcomes.push(hit);
  }
  return Object.freeze(outcomes);
};

const resolveSourceMeta = (state: BuilderState, raw: Readonly<Record<string, unknown>>): SchemaMetaMap | undefined => {
  const metaRaw = raw["meta"];
  if (metaRaw === undefined) return undefined;
  if (!isRecord(metaRaw)) return fail(`extension ${state.id} source.meta must be an object`);
  const entries: (readonly [string, string | number | boolean])[] = [];
  for (const [key, value] of objectEntries(metaRaw)) {
    if (key.length === 0 || key === "__proto__") return fail(`extension ${state.id} source.meta has an invalid key`);
    if (typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value)))
      return fail(`extension ${state.id} source.meta.${key} must be a string, finite number, or boolean`);
    entries.push([key, value]);
  }
  return Object.freeze(fromEntries(entries));
};

const resolveStartFrom = (state: BuilderState, raw: Readonly<Record<string, unknown>>): StartFrom => {
  const startFromRaw = raw["startFrom"];
  if (state.kind === "view" && startFromRaw !== undefined)
    return fail(`view extension ${state.id} source.startFrom is sink-only; views rebuild from snapshot on bootstrap`);
  if (startFromRaw === undefined) return state.kind === "sink" ? "latest" : "beginning";
  const startFrom = typeof startFromRaw === "string" ? pickOneOf(START_FROM, startFromRaw) : undefined;
  if (startFrom === undefined) return fail(`extension ${state.id} source.startFrom must be beginning or latest`);
  return startFrom;
};

const resolveSource = (state: BuilderState): ResolvedSource => {
  const raw: unknown = state.source;
  if (!isRecord(raw)) return fail(`extension ${state.id} missing .source()`);
  assertClosed(raw, ["outcomes", "cells", "scopes", "meta", "batchSize", "pollMs", "startFrom", "poison", "maxRetries"], "source");
  const { poison, maxRetriesRaw } = resolvePoison(state, raw);
  const outcomes = resolveOutcomes(state, raw);
  const cells =
    raw["cells"] === undefined ? [] : stringArray(raw["cells"], "source.cells").map((cell) => assertEntityId(cell, "source cell"));
  const scopes = raw["scopes"] === undefined ? [] : stringArray(raw["scopes"], "source.scopes");
  const meta = resolveSourceMeta(state, raw);
  const startFrom = resolveStartFrom(state, raw);
  return Object.freeze({
    outcomes,
    cells: Object.freeze(cells),
    scopes,
    ...(meta !== undefined ? { meta } : {}),
    batchSize: raw["batchSize"] === undefined ? 128 : positiveInt(raw["batchSize"], "source.batchSize"),
    pollMs: raw["pollMs"] === undefined ? 25 : positiveInt(raw["pollMs"], "source.pollMs"),
    poison,
    ...(maxRetriesRaw !== undefined ? { maxRetries: positiveInt(maxRetriesRaw, "source.maxRetries") } : {}),
    startFrom,
  });
};

const resolveLimits = (state: BuilderState): ResolvedLimits => {
  const raw: unknown = state.limits ?? {};
  if (!isRecord(raw)) return fail(`extension ${state.id} limits must be an object`);
  assertClosed(raw, ["maxQueryMs", "maxViewRows", "checkpointEveryOps", "checkpointEveryMs"], "limits");
  if (state.kind === "sink" && (raw["maxQueryMs"] !== undefined || raw["maxViewRows"] !== undefined))
    return fail(`sink extension ${state.id} must not set maxQueryMs or maxViewRows`);
  const checkpointEveryOps = optionalPositiveInt(raw["checkpointEveryOps"], "limits.checkpointEveryOps");
  const checkpointEveryMs = optionalPositiveInt(raw["checkpointEveryMs"], "limits.checkpointEveryMs");
  return Object.freeze({
    maxQueryMs: raw["maxQueryMs"] === undefined ? 250 : positiveInt(raw["maxQueryMs"], "limits.maxQueryMs"),
    maxViewRows: raw["maxViewRows"] === undefined ? 200 : positiveInt(raw["maxViewRows"], "limits.maxViewRows"),
    ...(checkpointEveryOps !== undefined ? { checkpointEveryOps } : {}),
    ...(checkpointEveryMs !== undefined ? { checkpointEveryMs } : {}),
  });
};

type ErasedOpen = () => unknown | Promise<unknown>;
type ErasedBatch = (arg: BatchArg<unknown, ExtKind, string>) => void | Promise<void>;
type ErasedRebuild = (arg: RebuildArg<unknown>) => void | Promise<void>;
type ErasedBundle = (arg: BundleChangeArg<unknown>) => "rebuild" | "noop" | Promise<"rebuild" | "noop">;
type ErasedCheckpoint = (arg: CheckpointArg<unknown>) => void | Promise<void>;
type ErasedShutdown = (arg: ShutdownArg<unknown>) => void | Promise<void>;

const isFn = <T>(value: unknown): value is T => typeof value === "function";

const optionalLifecycleFn = <T>(state: BuilderState, raw: Readonly<Record<string, unknown>>, key: string): T | undefined => {
  const value = raw[key];
  if (value !== undefined && !isFn<T>(value)) return fail(`extension ${state.id} lifecycle.${key} must be a function`);
  return isFn<T>(value) ? value : undefined;
};

interface RequiredLifecycle {
  readonly open: ErasedOpen;
  readonly onBatch: ErasedBatch;
}

const requiredLifecycle = (state: BuilderState, raw: Readonly<Record<string, unknown>>): RequiredLifecycle => {
  if (state.kind === "sink" && (raw["onRebuild"] !== undefined || raw["onBundleChange"] !== undefined))
    return fail(`sink extension ${state.id} must not set onRebuild or onBundleChange`);
  const open = raw["open"];
  const onBatch = raw["onBatch"];
  if (!isFn<ErasedOpen>(open)) return fail(`extension ${state.id} lifecycle.open must be a function`);
  if (!isFn<ErasedBatch>(onBatch)) return fail(`extension ${state.id} lifecycle.onBatch must be a function`);
  return { open, onBatch };
};

const assertCheckpointFn = (state: BuilderState, limits: ResolvedLimits, onCheckpoint: ErasedCheckpoint | undefined): void => {
  const checkpointDue = limits.checkpointEveryOps !== undefined || limits.checkpointEveryMs !== undefined;
  if (checkpointDue && onCheckpoint === undefined)
    fail(`extension ${state.id} sets a checkpoint limit and must provide lifecycle.onCheckpoint`);
};

const resolveLifecycle = (state: BuilderState, limits: ResolvedLimits): ErasedLifecycle => {
  const raw = state.lifecycle;
  if (raw === undefined) return fail(`extension ${state.id} missing .lifecycle()`);
  assertClosed(raw, ["open", "onBatch", "onRebuild", "onBundleChange", "onCheckpoint", "shutdown"], "lifecycle");
  const { open, onBatch } = requiredLifecycle(state, raw);
  const onRebuild = optionalLifecycleFn<ErasedRebuild>(state, raw, "onRebuild");
  const onBundleChange = optionalLifecycleFn<ErasedBundle>(state, raw, "onBundleChange");
  const onCheckpoint = optionalLifecycleFn<ErasedCheckpoint>(state, raw, "onCheckpoint");
  const shutdown = optionalLifecycleFn<ErasedShutdown>(state, raw, "shutdown");
  assertCheckpointFn(state, limits, onCheckpoint);
  return Object.freeze({
    open,
    onBatch,
    ...(onRebuild !== undefined ? { onRebuild } : {}),
    ...(onBundleChange !== undefined ? { onBundleChange } : {}),
    ...(onCheckpoint !== undefined ? { onCheckpoint } : {}),
    ...(shutdown !== undefined ? { shutdown } : {}),
  });
};

const taintPolicyOf = (value: unknown): TaintPolicy | undefined =>
  typeof value === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, value) : undefined;

const contractTaintPolicy = (
  extensionId: string,
  name: string,
  raw: Readonly<Record<string, unknown>>,
  contractRaw: Readonly<Record<string, unknown>>,
): TaintPolicy => {
  const declared = raw["taintPolicy"] === undefined ? contractRaw["taint_policy"] : raw["taintPolicy"];
  const taintPolicy = taintPolicyOf(declared);
  if (taintPolicy === undefined) return fail(`view ${extensionId}.${name} taintPolicy must be aggregate or clean_only`);
  return taintPolicy;
};

const resolveContractViewDef = (
  extensionId: string,
  name: string,
  raw: Readonly<Record<string, unknown>>,
  contractRaw: unknown,
): ResolvedViewDef => {
  assertClosed(raw, ["contract", "doc", "taintPolicy", "key", "cursorOf", "query"], `view ${extensionId}.${name}`);
  if (!isRecord(contractRaw)) return fail(`view ${extensionId}.${name} contract must be an ExternalViewSpec`);
  assertClosed(
    contractRaw,
    ["provider", "view", "doc", "taint_policy", "params", "row", "sim_mock"],
    `view ${extensionId}.${name} contract`,
  );
  const provider = contractRaw["provider"];
  const view = contractRaw["view"];
  if (typeof provider !== "string" || typeof view !== "string")
    return fail(`view ${extensionId}.${name} contract provider/view must be strings`);
  assertEntityId(provider, "contract provider");
  assertEntityId(view, "contract view");
  const paramsRaw = contractRaw["params"];
  const rowRaw = contractRaw["row"];
  if (!isSchemaNode(paramsRaw) || !isSchemaNode(rowRaw))
    return fail(`view ${extensionId}.${name} contract params/row must be schema nodes`);
  const params = objectNodeOf(paramsRaw, `view ${extensionId}.${name} params`);
  const row = objectNodeOf(rowRaw, `view ${extensionId}.${name} row`);
  const taintPolicy = contractTaintPolicy(extensionId, name, raw, contractRaw);
  const doc =
    raw["doc"] === undefined
      ? nonEmptyString(contractRaw["doc"], `view ${extensionId}.${name} doc`)
      : nonEmptyString(raw["doc"], `view ${extensionId}.${name} doc`);
  const simMock = contractRaw["sim_mock"];
  if (!isArrayOf(simMock)) return fail(`view ${extensionId}.${name} contract sim_mock must be an array`);
  const contract: ExternalViewSpec = Object.freeze({
    provider,
    view,
    doc: nonEmptyString(contractRaw["doc"], `view ${extensionId}.${name} contract doc`),
    taint_policy: taintPolicy,
    params,
    row,
    sim_mock: simMock.map(
      (item): JcsObject => (isJcsObject(item) ? item : fail(`view ${extensionId}.${name} contract sim_mock entries must be objects`)),
    ),
  });
  return finishViewDef(extensionId, name, raw, doc, taintPolicy, params, row, contract);
};

const plainTaintPolicy = (extensionId: string, name: string, raw: Readonly<Record<string, unknown>>): TaintPolicy => {
  if (raw["taintPolicy"] === undefined) return "aggregate";
  const taintPolicy = taintPolicyOf(raw["taintPolicy"]);
  if (taintPolicy === undefined) return fail(`view ${extensionId}.${name} taintPolicy must be aggregate or clean_only`);
  return taintPolicy;
};

const resolvePlainViewDef = (extensionId: string, name: string, raw: Readonly<Record<string, unknown>>): ResolvedViewDef => {
  assertClosed(raw, ["doc", "taintPolicy", "key", "cursorOf", "params", "row", "query"], `view ${extensionId}.${name}`);
  const doc = nonEmptyString(raw["doc"], `view ${extensionId}.${name} doc`);
  const taintPolicy = plainTaintPolicy(extensionId, name, raw);
  const params = schemaNodeOfDef(raw["params"], `view ${extensionId}.${name} params`);
  const row = schemaNodeOfDef(raw["row"], `view ${extensionId}.${name} row`);
  return finishViewDef(extensionId, name, raw, doc, taintPolicy, params, row, undefined);
};

const resolveViewDef = (extensionId: string, name: string, raw: unknown): ResolvedViewDef => {
  assertEntityId(name, "view name");
  if (!isRecord(raw)) return fail(`view ${extensionId}.${name} must be an object`);
  const contractRaw = raw["contract"];
  if (contractRaw !== undefined) return resolveContractViewDef(extensionId, name, raw, contractRaw);
  return resolvePlainViewDef(extensionId, name, raw);
};

const finishViewDef = (
  extensionId: string,
  name: string,
  raw: Readonly<Record<string, unknown>>,
  doc: string,
  taintPolicy: TaintPolicy,
  params: SchemaNode,
  row: SchemaNode,
  contract: ExternalViewSpec | undefined,
): ResolvedViewDef => {
  const keyRaw = raw["key"];
  const cursorOfRaw = raw["cursorOf"];
  const queryRaw = raw["query"];
  if (!isErasedQuery(queryRaw)) return fail(`view ${extensionId}.${name} query must be a function`);
  if (keyRaw === undefined && cursorOfRaw === undefined)
    return fail(`view ${extensionId}.${name} requires key or cursorOf so pagination always has a next_cursor`);
  let key: string | undefined;
  if (keyRaw !== undefined) {
    if (typeof keyRaw !== "string" || !rowPropertyNames(row).includes(keyRaw))
      return fail(`view ${extensionId}.${name} key must name a row field`);
    key = keyRaw;
  }
  if (cursorOfRaw !== undefined && !isErasedCursorOf(cursorOfRaw)) return fail(`view ${extensionId}.${name} cursorOf must be a function`);
  return Object.freeze({
    name,
    doc,
    taintPolicy,
    params,
    row,
    ...(key !== undefined ? { key } : {}),
    ...(isErasedCursorOf(cursorOfRaw) ? { cursorOf: cursorOfRaw } : {}),
    query: queryRaw,
    ...(contract !== undefined ? { contract } : {}),
  });
};

const buildSpec = (state: BuilderState): ViewExtensionSpec<string, unknown> | SinkExtensionSpec<string, unknown> => {
  const id = assertEntityId(state.id, "extension id");
  const doc = nonEmptyString(state.doc, `extension ${id} doc`);
  const source = resolveSource(state);
  const limits = resolveLimits(state);
  const lifecycle = resolveLifecycle(state, limits);
  if (state.kind === "sink") {
    return Object.freeze({ id, kind: "sink", doc, source, limits, lifecycle });
  }
  const modeRaw: unknown = state.mode;
  const mode = typeof modeRaw === "string" ? pickOneOf(LOG_MODES, modeRaw) : undefined;
  if (mode === undefined) return fail(`view extension ${id} missing .mode("state" | "history")`);
  if (state.views === undefined) return fail(`view extension ${id} missing .views()`);
  const names = Object.keys(state.views);
  if (names.length === 0) return fail(`view extension ${id} views must be non-empty`);
  const views = Object.freeze(
    fromEntries(names.map((name): readonly [string, ResolvedViewDef] => [name, resolveViewDef(id, name, state.views?.[name])])),
  );
  return Object.freeze({ id, kind: "view", doc, mode, source, limits, lifecycle, views, viewNames: Object.freeze(names) });
};

const once = <T>(current: T | undefined, label: string, next: T): T => (current === undefined ? next : fail(`${label} already configured`));

const makeBuilder = (state: BuilderState): BuilderCore => {
  const next = (patch: Partial<BuilderState>): BuilderCore => makeBuilder({ ...state, ...patch });
  return Object.freeze({
    doc: (text: string): BuilderCore => next({ doc: once(state.doc, "doc", text) }),
    mode: (mode: LogMode): BuilderCore =>
      state.kind === "sink" ? fail(`sink extension ${state.id} has no .mode()`) : next({ mode: once(state.mode, "mode", mode) }),
    source: (input: SourceInput): BuilderCore => next({ source: once(state.source, "source", input) }),
    limits: (limits: ViewLimitsInput): BuilderCore =>
      state.lifecycle !== undefined
        ? fail(`extension ${state.id} limits must be configured before lifecycle so the checkpoint lock can bind`)
        : next({ limits: once(state.limits, "limits", limits) }),
    lifecycle: (input: Readonly<Record<string, unknown>>): BuilderCore => {
      if (state.source === undefined) return fail(`extension ${state.id} lifecycle requires .source() first`);
      if (state.kind === "view" && state.mode === undefined) return fail(`view extension ${state.id} lifecycle requires .mode() first`);
      return next({ lifecycle: once(state.lifecycle, "lifecycle", input) });
    },
    views: (
      views: Readonly<Record<string, unknown>> | ((define: (def: unknown) => unknown) => Readonly<Record<string, unknown>>),
    ): BuilderCore => {
      if (state.kind === "sink") return fail(`sink extension ${state.id} has no .views()`);
      if (state.lifecycle === undefined) return fail(`view extension ${state.id} views require .lifecycle() first so THandle is known`);
      const resolved = typeof views === "function" ? views((def: unknown): unknown => def) : views;
      if (!isRecord(resolved)) return fail(`view extension ${state.id} views must be an object or a define callback returning an object`);
      return next({ views: once(state.views, "views", resolved) });
    },
    build: (): ViewExtensionSpec<string, unknown> | SinkExtensionSpec<string, unknown> => buildSpec(state),
  });
};

const isViewBuilder = <TId extends string>(
  builder: BuilderCore,
): builder is BuilderCore & ViewExtensionBuilder<TId, unknown, InitialViewPhase> =>
  [builder.doc, builder.mode, builder.source, builder.limits, builder.lifecycle, builder.views, builder.build].every(
    (fn) => typeof fn === "function",
  );

const isSinkBuilder = <TId extends string>(
  builder: BuilderCore,
): builder is BuilderCore & SinkExtensionBuilder<TId, unknown, InitialSinkPhase> =>
  [builder.doc, builder.source, builder.limits, builder.lifecycle, builder.build].every((fn) => typeof fn === "function");

export function viewExtension<TId extends string>(id: TId): ViewExtensionBuilder<TId, unknown, InitialViewPhase> {
  const builder = makeBuilder({ kind: "view", id });
  return isViewBuilder<TId>(builder) ? builder : fail("viewExtension builder shape corrupt");
}

export function sinkExtension<TId extends string>(id: TId): SinkExtensionBuilder<TId, unknown, InitialSinkPhase> {
  const builder = makeBuilder({ kind: "sink", id });
  return isSinkBuilder<TId>(builder) ? builder : fail("sinkExtension builder shape corrupt");
}

interface ContractOptions {
  readonly query: ErasedQuery;
  readonly keyRaw: unknown;
  readonly cursorOfRaw: unknown;
}

const contractOptionsOf = (raw: Readonly<Record<string, unknown>>): ContractOptions => {
  if (hasOwn(raw, "contract")) return fail("fromContract options must not carry contract");
  const queryRaw = raw["query"];
  if (!isErasedQuery(queryRaw)) return fail("fromContract options.query must be a function");
  const keyRaw = raw["key"];
  const cursorOfRaw = raw["cursorOf"];
  if (keyRaw === undefined && cursorOfRaw === undefined) return fail("fromContract requires key or cursorOf");
  return { query: queryRaw, keyRaw, cursorOfRaw };
};

const fromContractTaint = (raw: Readonly<Record<string, unknown>>): TaintPolicy | undefined => {
  const taintRaw = raw["taintPolicy"];
  if (taintRaw === undefined) return undefined;
  const taintPolicy = taintPolicyOf(taintRaw);
  if (taintPolicy === undefined) return fail("fromContract taintPolicy must be aggregate or clean_only");
  return taintPolicy;
};

export function fromContract<THandle>(spec: ExternalViewSpec, options: FromContractOptions<THandle>): ContractViewDef<THandle> {
  if (!isRecord(spec) || !isRecord(options)) return fail("fromContract requires an ExternalViewSpec and options");
  const raw: Readonly<Record<string, unknown>> = options;
  const { query, keyRaw, cursorOfRaw } = contractOptionsOf(raw);
  const docRaw = raw["doc"];
  const taintPolicy = fromContractTaint(raw);
  const base = {
    contract: spec,
    ...(docRaw !== undefined ? { doc: nonEmptyString(docRaw, "fromContract doc") } : {}),
    ...(taintPolicy !== undefined ? { taintPolicy } : {}),
    query,
  };
  if (typeof keyRaw === "string") {
    return Object.freeze({
      ...base,
      key: keyRaw,
      ...(isErasedCursorOf(cursorOfRaw) ? { cursorOf: cursorOfRaw } : {}),
    });
  }
  if (isErasedCursorOf(cursorOfRaw)) return Object.freeze({ ...base, cursorOf: cursorOfRaw });
  return fail("fromContract requires key or cursorOf");
}
