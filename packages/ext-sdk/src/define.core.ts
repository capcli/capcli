import {
  EXTERNAL_VIEW_TAINT_POLICIES,
  type ExternalViewSpec,
  JOURNAL_OUTCOMES,
  type JcsObject,
  type JournalOutcome,
  type LogMode,
  type SchemaMetaMap,
  type SchemaNode,
  type TaintPolicy,
  assertClosedKeys,
  assertEntityId,
  contractFail,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isPlainRecord,
  objectEntries,
  optInt,
  optStr,
  optStrArr,
  pickOneOf,
  reqNonEmptyStr,
  reqObjValue,
  reqStr,
  secretPathsCore,
  unwrapSchema,
} from "@capcli/protocol";
import { once } from "@capcli/sdk";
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
  SinkSourceInput,
  StartFrom,
  ViewExtensionBuilder,
  ViewExtensionSpec,
  ViewLimitsInput,
} from "./ext.types.js";

const POISON_MODES: readonly PoisonMode[] = ["retry", "quarantine", "halt"];
const START_FROM: readonly StartFrom[] = ["beginning", "latest"];
const LOG_MODES: readonly LogMode[] = ["state", "history"];

const assertNoSecret = (node: SchemaNode, label: string): void => {
  const paths = secretPathsCore(node, label);
  if (paths.length > 0) contractFail(`${paths[0]} is secret; extension views must not carry secret fields in params or row`);
};

const strictStringArray = (values: readonly string[], label: string): readonly string[] => {
  const out: string[] = [];
  for (const item of values) {
    if (item.length === 0) return contractFail(`${label} must be an array of non-empty strings`);
    if (out.includes(item)) return contractFail(`${label} must not contain duplicates`);
    out.push(item);
  }
  return Object.freeze(out);
};

const isSchemaNode = (value: unknown): value is SchemaNode =>
  isPlainRecord(value) && typeof value["kind"] === "string" && isPlainRecord(value["meta"]);

const objectNodeOf = (node: SchemaNode, label: string): SchemaNode => {
  if (unwrapSchema(node).kind !== "object") return contractFail(`${label} must be an object schema`);
  assertNoSecret(node, label);
  return node;
};

const schemaNodeOfDef = (value: unknown, label: string): SchemaNode => {
  if (!isPlainRecord(value) || !isSchemaNode(value["node"])) return contractFail(`${label} requires a SchemaDef from s.object(...)`);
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
  readonly source?: SinkSourceInput | undefined;
  readonly limits?: ViewLimitsInput | undefined;
  readonly lifecycle?: Readonly<Record<string, unknown>> | undefined;
  readonly views?: Readonly<Record<string, unknown>> | undefined;
}

interface BuilderCore {
  readonly doc: (text: string) => BuilderCore;
  readonly mode: (mode: LogMode) => BuilderCore;
  readonly source: (input: SinkSourceInput) => BuilderCore;
  readonly limits: (limits: ViewLimitsInput) => BuilderCore;
  readonly lifecycle: (input: Readonly<Record<string, unknown>>) => BuilderCore;
  readonly views: (
    views: Readonly<Record<string, unknown>> | ((define: (def: unknown) => unknown) => Readonly<Record<string, unknown>>),
  ) => BuilderCore;
  readonly build: () => ViewExtensionSpec<string, unknown> | SinkExtensionSpec<string, unknown>;
}

const resolvePoison = (state: BuilderState, raw: JcsObject): PoisonMode => {
  const poisonRaw = raw["poison"];
  let poison: PoisonMode | undefined;
  if (poisonRaw === undefined) poison = "quarantine";
  else if (typeof poisonRaw === "string") poison = pickOneOf(POISON_MODES, poisonRaw);
  if (poison === undefined) return contractFail(`extension ${state.id} source.poison must be retry, quarantine, or halt`);
  const maxRetriesRaw = raw["maxRetries"];
  if (poison === "retry" && maxRetriesRaw === undefined)
    return contractFail(`extension ${state.id} source.poison retry requires maxRetries`);
  if (poison !== "retry" && maxRetriesRaw !== undefined)
    return contractFail(`extension ${state.id} source.maxRetries is only allowed with poison retry`);
  return poison;
};

const resolveOutcomes = (state: BuilderState, raw: JcsObject): readonly JournalOutcome[] => {
  const outcomesRaw = raw["outcomes"];
  if (outcomesRaw === undefined) return Object.freeze<readonly JournalOutcome[]>(["committed"]);
  if (!isArrayOf(outcomesRaw) || outcomesRaw.length === 0)
    return contractFail(`extension ${state.id} source.outcomes must be a non-empty array`);
  const outcomes: JournalOutcome[] = [];
  for (const item of outcomesRaw) {
    const hit = typeof item === "string" ? pickOneOf(JOURNAL_OUTCOMES, item) : undefined;
    if (hit === undefined) return contractFail(`extension ${state.id} source.outcomes contains an unknown outcome`);
    if (outcomes.includes(hit)) return contractFail(`extension ${state.id} source.outcomes must not contain duplicates`);
    outcomes.push(hit);
  }
  return Object.freeze(outcomes);
};

const resolveSourceMeta = (state: BuilderState, raw: JcsObject): SchemaMetaMap | undefined => {
  const metaRaw = raw["meta"];
  if (metaRaw === undefined) return undefined;
  if (!isPlainRecord(metaRaw)) return contractFail(`extension ${state.id} source.meta must be an object`);
  const entries: (readonly [string, string | number | boolean])[] = [];
  for (const [key, value] of objectEntries(metaRaw)) {
    if (key.length === 0 || key === "__proto__") return contractFail(`extension ${state.id} source.meta has an invalid key`);
    if (typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value)))
      return contractFail(`extension ${state.id} source.meta.${key} must be a string, finite number, or boolean`);
    entries.push([key, value]);
  }
  return Object.freeze(fromEntries(entries));
};

const resolveStartFrom = (state: BuilderState, raw: JcsObject): StartFrom => {
  const startFromRaw = raw["startFrom"];
  if (state.kind === "view" && startFromRaw !== undefined)
    return contractFail(`view extension ${state.id} source.startFrom is sink-only; views rebuild from snapshot on bootstrap`);
  if (startFromRaw === undefined) return state.kind === "sink" ? "latest" : "beginning";
  const startFrom = typeof startFromRaw === "string" ? pickOneOf(START_FROM, startFromRaw) : undefined;
  if (startFrom === undefined) return contractFail(`extension ${state.id} source.startFrom must be beginning or latest`);
  return startFrom;
};

const resolveSource = (state: BuilderState): ResolvedSource => {
  if (state.source === undefined) return contractFail(`extension ${state.id} missing .source()`);
  const raw = reqObjValue(state.source, "source", { fail: () => contractFail(`extension ${state.id} missing .source()`) });
  assertClosedKeys(raw, ["outcomes", "cells", "scopes", "meta", "batchSize", "pollMs", "startFrom", "poison", "maxRetries"], "source");
  const poison = resolvePoison(state, raw);
  const outcomes = resolveOutcomes(state, raw);
  const cellsRaw = optStrArr(raw, "cells", { label: "source.cells" });
  const cells =
    cellsRaw === undefined ? [] : strictStringArray(cellsRaw, "source.cells").map((cell) => assertEntityId(cell, "source cell"));
  const scopesRaw = optStrArr(raw, "scopes", { label: "source.scopes" });
  const scopes = scopesRaw === undefined ? Object.freeze([]) : strictStringArray(scopesRaw, "source.scopes");
  const meta = resolveSourceMeta(state, raw);
  const startFrom = resolveStartFrom(state, raw);
  const maxRetries = optInt(raw, "maxRetries", {
    min: 1,
    label: "source.maxRetries",
    fail: () => contractFail("source.maxRetries must be a positive integer"),
  });
  return Object.freeze({
    outcomes,
    cells: Object.freeze(cells),
    scopes,
    ...(meta !== undefined ? { meta } : {}),
    batchSize:
      optInt(raw, "batchSize", {
        min: 1,
        label: "source.batchSize",
        fail: () => contractFail("source.batchSize must be a positive integer"),
      }) ?? 128,
    pollMs:
      optInt(raw, "pollMs", { min: 1, label: "source.pollMs", fail: () => contractFail("source.pollMs must be a positive integer") }) ?? 25,
    poison,
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    startFrom,
  });
};

const resolveLimits = (state: BuilderState): ResolvedLimits => {
  const raw = reqObjValue(state.limits ?? {}, "limits", { fail: () => contractFail(`extension ${state.id} limits must be an object`) });
  assertClosedKeys(raw, ["maxQueryMs", "maxViewRows", "checkpointEveryOps", "checkpointEveryMs"], "limits");
  if (state.kind === "sink" && (raw["maxQueryMs"] !== undefined || raw["maxViewRows"] !== undefined))
    return contractFail(`sink extension ${state.id} must not set maxQueryMs or maxViewRows`);
  const checkpointEveryOps = optInt(raw, "checkpointEveryOps", {
    min: 1,
    label: "limits.checkpointEveryOps",
    fail: () => contractFail("limits.checkpointEveryOps must be a positive integer"),
  });
  const checkpointEveryMs = optInt(raw, "checkpointEveryMs", {
    min: 1,
    label: "limits.checkpointEveryMs",
    fail: () => contractFail("limits.checkpointEveryMs must be a positive integer"),
  });
  return Object.freeze({
    maxQueryMs:
      optInt(raw, "maxQueryMs", {
        min: 1,
        label: "limits.maxQueryMs",
        fail: () => contractFail("limits.maxQueryMs must be a positive integer"),
      }) ?? 250,
    maxViewRows:
      optInt(raw, "maxViewRows", {
        min: 1,
        label: "limits.maxViewRows",
        fail: () => contractFail("limits.maxViewRows must be a positive integer"),
      }) ?? 200,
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

const optionalLifecycleFn = <T>(state: BuilderState, raw: JcsObject, key: string): T | undefined => {
  const value = raw[key];
  if (value !== undefined && !isFn<T>(value)) return contractFail(`extension ${state.id} lifecycle.${key} must be a function`);
  return isFn<T>(value) ? value : undefined;
};

interface RequiredLifecycle {
  readonly open: ErasedOpen;
  readonly onBatch: ErasedBatch;
}

const requiredLifecycle = (state: BuilderState, raw: JcsObject): RequiredLifecycle => {
  if (state.kind === "sink" && (raw["onRebuild"] !== undefined || raw["onBundleChange"] !== undefined))
    return contractFail(`sink extension ${state.id} must not set onRebuild or onBundleChange`);
  const open = raw["open"];
  const onBatch = raw["onBatch"];
  if (!isFn<ErasedOpen>(open)) return contractFail(`extension ${state.id} lifecycle.open must be a function`);
  if (!isFn<ErasedBatch>(onBatch)) return contractFail(`extension ${state.id} lifecycle.onBatch must be a function`);
  return { open, onBatch };
};

const assertCheckpointFn = (state: BuilderState, limits: ResolvedLimits, onCheckpoint: ErasedCheckpoint | undefined): void => {
  const checkpointDue = limits.checkpointEveryOps !== undefined || limits.checkpointEveryMs !== undefined;
  if (checkpointDue && onCheckpoint === undefined)
    contractFail(`extension ${state.id} sets a checkpoint limit and must provide lifecycle.onCheckpoint`);
};

const resolveLifecycle = (state: BuilderState, limits: ResolvedLimits): ErasedLifecycle => {
  if (state.lifecycle === undefined) return contractFail(`extension ${state.id} missing .lifecycle()`);
  const raw = reqObjValue(state.lifecycle, "lifecycle", { fail: () => contractFail(`extension ${state.id} missing .lifecycle()`) });
  assertClosedKeys(raw, ["open", "onBatch", "onRebuild", "onBundleChange", "onCheckpoint", "shutdown"], "lifecycle");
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

const taintPolicyOrFail = (extensionId: string, name: string, declared: unknown): TaintPolicy => {
  const taintPolicy = taintPolicyOf(declared);
  if (taintPolicy === undefined) return contractFail(`view ${extensionId}.${name} taintPolicy must be aggregate or clean_only`);
  return taintPolicy;
};

const viewDocOf = (obj: JcsObject, label: string): string =>
  reqNonEmptyStr(obj, "doc", { label, fail: () => contractFail(`${label} must be a non-empty string`) });

const contractNameOf = (contractObj: JcsObject, extensionId: string, name: string, key: string): string =>
  reqStr(contractObj, key, {
    label: `view ${extensionId}.${name} contract ${key}`,
    fail: () => contractFail(`view ${extensionId}.${name} contract provider/view must be strings`),
  });

const resolveContractViewDef = (extensionId: string, name: string, raw: JcsObject, contractRaw: unknown): ResolvedViewDef => {
  assertClosedKeys(raw, ["contract", "doc", "taintPolicy", "key", "cursorOf", "query"], `view ${extensionId}.${name}`);
  const contractObj = reqObjValue(contractRaw, `view ${extensionId}.${name} contract`, {
    fail: () => contractFail(`view ${extensionId}.${name} contract must be an ExternalViewSpec`),
  });
  assertClosedKeys(
    contractObj,
    ["provider", "view", "doc", "taint_policy", "params", "row", "sim_mock"],
    `view ${extensionId}.${name} contract`,
  );
  const provider = contractNameOf(contractObj, extensionId, name, "provider");
  const view = contractNameOf(contractObj, extensionId, name, "view");
  assertEntityId(provider, "contract provider");
  assertEntityId(view, "contract view");
  const paramsRaw = contractObj["params"];
  const rowRaw = contractObj["row"];
  if (!isSchemaNode(paramsRaw) || !isSchemaNode(rowRaw))
    return contractFail(`view ${extensionId}.${name} contract params/row must be schema nodes`);
  const params = objectNodeOf(paramsRaw, `view ${extensionId}.${name} params`);
  const row = objectNodeOf(rowRaw, `view ${extensionId}.${name} row`);
  const taintPolicy = taintPolicyOrFail(
    extensionId,
    name,
    raw["taintPolicy"] === undefined ? contractObj["taint_policy"] : raw["taintPolicy"],
  );
  const contractDoc = viewDocOf(contractObj, `view ${extensionId}.${name} contract doc`);
  const doc =
    optStr(raw, "doc", {
      nonEmpty: true,
      label: `view ${extensionId}.${name} doc`,
      fail: () => contractFail(`view ${extensionId}.${name} doc must be a non-empty string`),
    }) ?? contractDoc;
  const simMock = contractObj["sim_mock"];
  if (!isArrayOf(simMock)) return contractFail(`view ${extensionId}.${name} contract sim_mock must be an array`);
  const contract: ExternalViewSpec = Object.freeze({
    provider,
    view,
    doc: contractDoc,
    taint_policy: taintPolicy,
    params,
    row,
    sim_mock: simMock.map(
      (item): JcsObject =>
        isJcsObject(item) ? item : contractFail(`view ${extensionId}.${name} contract sim_mock entries must be objects`),
    ),
  });
  return finishViewDef(extensionId, name, raw, doc, taintPolicy, params, row, contract);
};

const plainTaintPolicy = (extensionId: string, name: string, raw: JcsObject): TaintPolicy =>
  raw["taintPolicy"] === undefined ? "aggregate" : taintPolicyOrFail(extensionId, name, raw["taintPolicy"]);

const resolvePlainViewDef = (extensionId: string, name: string, raw: JcsObject): ResolvedViewDef => {
  assertClosedKeys(raw, ["doc", "taintPolicy", "key", "cursorOf", "params", "row", "query"], `view ${extensionId}.${name}`);
  const doc = viewDocOf(raw, `view ${extensionId}.${name} doc`);
  const taintPolicy = plainTaintPolicy(extensionId, name, raw);
  const params = schemaNodeOfDef(raw["params"], `view ${extensionId}.${name} params`);
  const row = schemaNodeOfDef(raw["row"], `view ${extensionId}.${name} row`);
  return finishViewDef(extensionId, name, raw, doc, taintPolicy, params, row, undefined);
};

const resolveViewDef = (extensionId: string, name: string, raw: unknown): ResolvedViewDef => {
  assertEntityId(name, "view name");
  const obj = reqObjValue(raw, `view ${extensionId}.${name}`, {
    fail: () => contractFail(`view ${extensionId}.${name} must be an object`),
  });
  const contractRaw = obj["contract"];
  if (contractRaw !== undefined) return resolveContractViewDef(extensionId, name, obj, contractRaw);
  return resolvePlainViewDef(extensionId, name, obj);
};

const finishViewDef = (
  extensionId: string,
  name: string,
  raw: JcsObject,
  doc: string,
  taintPolicy: TaintPolicy,
  params: SchemaNode,
  row: SchemaNode,
  contract: ExternalViewSpec | undefined,
): ResolvedViewDef => {
  const keyRaw = raw["key"];
  const cursorOfRaw = raw["cursorOf"];
  const queryRaw = raw["query"];
  if (!isErasedQuery(queryRaw)) return contractFail(`view ${extensionId}.${name} query must be a function`);
  if (keyRaw === undefined && cursorOfRaw === undefined)
    return contractFail(`view ${extensionId}.${name} requires key or cursorOf so pagination always has a next_cursor`);
  let key: string | undefined;
  if (keyRaw !== undefined) {
    if (typeof keyRaw !== "string" || !rowPropertyNames(row).includes(keyRaw))
      return contractFail(`view ${extensionId}.${name} key must name a row field`);
    key = keyRaw;
  }
  if (cursorOfRaw !== undefined && !isErasedCursorOf(cursorOfRaw))
    return contractFail(`view ${extensionId}.${name} cursorOf must be a function`);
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
  const doc = reqNonEmptyStr(reqObjValue(state, `extension ${id}`), "doc", {
    label: `extension ${id} doc`,
    fail: () => contractFail(`extension ${id} doc must be a non-empty string`),
  });
  const source = resolveSource(state);
  const limits = resolveLimits(state);
  const lifecycle = resolveLifecycle(state, limits);
  if (state.kind === "sink") {
    return Object.freeze({ id, kind: "sink", doc, source, limits, lifecycle });
  }
  const modeRaw: unknown = state.mode;
  const mode = typeof modeRaw === "string" ? pickOneOf(LOG_MODES, modeRaw) : undefined;
  if (mode === undefined) return contractFail(`view extension ${id} missing .mode("state" | "history")`);
  if (state.views === undefined) return contractFail(`view extension ${id} missing .views()`);
  const names = Object.keys(state.views);
  if (names.length === 0) return contractFail(`view extension ${id} views must be non-empty`);
  const views = Object.freeze(
    fromEntries(names.map((name): readonly [string, ResolvedViewDef] => [name, resolveViewDef(id, name, state.views?.[name])])),
  );
  return Object.freeze({ id, kind: "view", doc, mode, source, limits, lifecycle, views, viewNames: Object.freeze(names) });
};

const makeBuilder = (state: BuilderState): BuilderCore => {
  const next = (patch: Partial<BuilderState>): BuilderCore => makeBuilder({ ...state, ...patch });
  return Object.freeze({
    doc: (text: string): BuilderCore => next({ doc: once(state.doc, "doc", text) }),
    mode: (mode: LogMode): BuilderCore =>
      state.kind === "sink" ? contractFail(`sink extension ${state.id} has no .mode()`) : next({ mode: once(state.mode, "mode", mode) }),
    source: (input: SinkSourceInput): BuilderCore => next({ source: once(state.source, "source", input) }),
    limits: (limits: ViewLimitsInput): BuilderCore =>
      state.lifecycle !== undefined
        ? contractFail(`extension ${state.id} limits must be configured before lifecycle so the checkpoint lock can bind`)
        : next({ limits: once(state.limits, "limits", limits) }),
    lifecycle: (input: Readonly<Record<string, unknown>>): BuilderCore => {
      if (state.source === undefined) return contractFail(`extension ${state.id} lifecycle requires .source() first`);
      if (state.kind === "view" && state.mode === undefined)
        return contractFail(`view extension ${state.id} lifecycle requires .mode() first`);
      return next({ lifecycle: once(state.lifecycle, "lifecycle", input) });
    },
    views: (
      views: Readonly<Record<string, unknown>> | ((define: (def: unknown) => unknown) => Readonly<Record<string, unknown>>),
    ): BuilderCore => {
      if (state.kind === "sink") return contractFail(`sink extension ${state.id} has no .views()`);
      if (state.lifecycle === undefined)
        return contractFail(`view extension ${state.id} views require .lifecycle() first so THandle is known`);
      const resolved = typeof views === "function" ? views((def: unknown): unknown => def) : views;
      if (!isPlainRecord(resolved))
        return contractFail(`view extension ${state.id} views must be an object or a define callback returning an object`);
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
  return isViewBuilder<TId>(builder) ? builder : contractFail("viewExtension builder shape corrupt");
}

export function sinkExtension<TId extends string>(id: TId): SinkExtensionBuilder<TId, unknown, InitialSinkPhase> {
  const builder = makeBuilder({ kind: "sink", id });
  return isSinkBuilder<TId>(builder) ? builder : contractFail("sinkExtension builder shape corrupt");
}

interface ContractOptions {
  readonly query: ErasedQuery;
  readonly keyRaw: unknown;
  readonly cursorOfRaw: unknown;
}

const contractOptionsOf = (raw: JcsObject): ContractOptions => {
  if (hasOwn(raw, "contract")) return contractFail("fromContract options must not carry contract");
  const queryRaw = raw["query"];
  if (!isErasedQuery(queryRaw)) return contractFail("fromContract options.query must be a function");
  const keyRaw = raw["key"];
  const cursorOfRaw = raw["cursorOf"];
  if (keyRaw === undefined && cursorOfRaw === undefined) return contractFail("fromContract requires key or cursorOf");
  return { query: queryRaw, keyRaw, cursorOfRaw };
};

const fromContractTaint = (raw: JcsObject): TaintPolicy | undefined => {
  const taintRaw = raw["taintPolicy"];
  if (taintRaw === undefined) return undefined;
  const taintPolicy = taintPolicyOf(taintRaw);
  if (taintPolicy === undefined) return contractFail("fromContract taintPolicy must be aggregate or clean_only");
  return taintPolicy;
};

export function fromContract<THandle>(spec: ExternalViewSpec, options: FromContractOptions<THandle>): ContractViewDef<THandle> {
  if (!isPlainRecord(spec) || !isPlainRecord(options)) return contractFail("fromContract requires an ExternalViewSpec and options");
  const raw = reqObjValue(options, "fromContract options");
  const { query, keyRaw, cursorOfRaw } = contractOptionsOf(raw);
  const doc = optStr(raw, "doc", {
    nonEmpty: true,
    label: "fromContract doc",
    fail: () => contractFail("fromContract doc must be a non-empty string"),
  });
  const taintPolicy = fromContractTaint(raw);
  const base = {
    contract: spec,
    ...(doc !== undefined ? { doc } : {}),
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
  return contractFail("fromContract requires key or cursorOf");
}
