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
  decodeStruct,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  isPlainRecord,
  objectEntries,
  optStr,
  pickOneOf,
  reqNonEmptyStr,
  reqObjValue,
  reqStr,
  secretPathsCore,
  unwrapSchema,
} from "@capcli/protocol";
import { type PhasedNext, isFn, isSchemaNode, makePhasedBuilder, once, strictStringArray } from "@capcli/sdk";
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

const objectNodeOf = (node: SchemaNode, label: string): SchemaNode => {
  if (unwrapSchema(node).kind !== "object") return contractFail(`${label} must be an object schema`);
  assertNoSecret(node, label);
  return node;
};

const schemaNodeOfDef = (value: unknown, label: string): SchemaNode => {
  const node: unknown = isPlainRecord(value) ? value["node"] : undefined;
  if (!isSchemaNode(node)) return contractFail(`${label} requires a SchemaDef from s.object(...)`);
  return objectNodeOf(node, label);
};

const rowPropertyNames = (node: SchemaNode): readonly string[] => {
  const unwrapped = unwrapSchema(node);
  return unwrapped.kind === "object" ? Object.keys(unwrapped.properties) : [];
};

type ErasedQuery = ResolvedViewDef["query"];
type ErasedCursorOf = (row: JcsObject) => string;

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

const posIntOf = (value: unknown, label: string, fail: (message: string) => never): number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fail(`${label} must be a positive integer`);

const outcomesOf = (state: BuilderState, value: unknown): readonly JournalOutcome[] => {
  if (!isArrayOf(value) || value.length === 0) return contractFail(`extension ${state.id} source.outcomes must be a non-empty array`);
  const outcomes: JournalOutcome[] = [];
  for (const item of value) {
    const hit = typeof item === "string" ? pickOneOf(JOURNAL_OUTCOMES, item) : undefined;
    if (hit === undefined) return contractFail(`extension ${state.id} source.outcomes contains an unknown outcome`);
    if (outcomes.includes(hit)) return contractFail(`extension ${state.id} source.outcomes must not contain duplicates`);
    outcomes.push(hit);
  }
  return Object.freeze(outcomes);
};

const sourceMetaOf = (state: BuilderState, value: unknown): SchemaMetaMap => {
  if (!isPlainRecord(value)) return contractFail(`extension ${state.id} source.meta must be an object`);
  const entries: (readonly [string, string | number | boolean])[] = [];
  for (const [key, item] of objectEntries(value)) {
    if (key.length === 0 || key === "__proto__") return contractFail(`extension ${state.id} source.meta has an invalid key`);
    if (typeof item !== "string" && typeof item !== "boolean" && !(typeof item === "number" && Number.isFinite(item)))
      return contractFail(`extension ${state.id} source.meta.${key} must be a string, finite number, or boolean`);
    entries.push([key, item]);
  }
  return Object.freeze(fromEntries(entries));
};

const resolveSource = (state: BuilderState): ResolvedSource => {
  if (state.source === undefined) return contractFail(`extension ${state.id} missing .source()`);
  const spec = decodeStruct(
    state.source,
    {
      outcomes: { kind: "custom", optional: true, decode: (value) => outcomesOf(state, value) },
      cells: { kind: "array", optional: true, items: { kind: "string" } },
      scopes: { kind: "array", optional: true, items: { kind: "string" } },
      meta: { kind: "custom", optional: true, decode: (value) => sourceMetaOf(state, value) },
      batch_size: { kind: "custom", optional: true, decode: posIntOf },
      poll_ms: { kind: "custom", optional: true, decode: posIntOf },
      start_from: { kind: "enum", optional: true, values: START_FROM },
      poison: { kind: "enum", optional: true, values: POISON_MODES },
      max_retries: { kind: "custom", optional: true, decode: posIntOf },
    },
    { label: "source" },
  );
  const poison = spec.poison ?? "quarantine";
  if (poison === "retry" && spec.max_retries === undefined)
    return contractFail(`extension ${state.id} source.poison retry requires max_retries`);
  if (poison !== "retry" && spec.max_retries !== undefined)
    return contractFail(`extension ${state.id} source.max_retries is only allowed with poison retry`);
  if (state.kind === "view" && spec.start_from !== undefined)
    return contractFail(`view extension ${state.id} source.start_from is sink-only; views rebuild from snapshot on bootstrap`);
  return Object.freeze({
    outcomes: spec.outcomes ?? Object.freeze<readonly JournalOutcome[]>(["committed"]),
    cells: Object.freeze(
      spec.cells === undefined ? [] : strictStringArray(spec.cells, "source.cells").map((cell) => assertEntityId(cell, "source cell")),
    ),
    scopes: spec.scopes === undefined ? Object.freeze([]) : strictStringArray(spec.scopes, "source.scopes"),
    ...(spec.meta !== undefined ? { meta: spec.meta } : {}),
    batch_size: spec.batch_size ?? 128,
    poll_ms: spec.poll_ms ?? 25,
    poison,
    ...(spec.max_retries !== undefined ? { max_retries: spec.max_retries } : {}),
    start_from: spec.start_from ?? (state.kind === "sink" ? "latest" : "beginning"),
  });
};

const resolveLimits = (state: BuilderState): ResolvedLimits => {
  const spec = decodeStruct(
    state.limits ?? {},
    {
      max_query_ms: { kind: "custom", optional: true, decode: posIntOf },
      max_view_rows: { kind: "custom", optional: true, decode: posIntOf },
      checkpoint_every_ops: { kind: "custom", optional: true, decode: posIntOf },
      checkpoint_every_ms: { kind: "custom", optional: true, decode: posIntOf },
    },
    { label: "limits" },
  );
  if (state.kind === "sink" && (spec.max_query_ms !== undefined || spec.max_view_rows !== undefined))
    return contractFail(`sink extension ${state.id} must not set max_query_ms or max_view_rows`);
  return Object.freeze({
    max_query_ms: spec.max_query_ms ?? 250,
    max_view_rows: spec.max_view_rows ?? 200,
    ...(spec.checkpoint_every_ops !== undefined ? { checkpoint_every_ops: spec.checkpoint_every_ops } : {}),
    ...(spec.checkpoint_every_ms !== undefined ? { checkpoint_every_ms: spec.checkpoint_every_ms } : {}),
  });
};

type ErasedOpen = () => unknown | Promise<unknown>;
type ErasedBatch = (arg: BatchArg<unknown, ExtKind, string>) => void | Promise<void>;
type ErasedRebuild = (arg: RebuildArg<unknown>) => void | Promise<void>;
type ErasedBundle = (arg: BundleChangeArg<unknown>) => "rebuild" | "noop" | Promise<"rebuild" | "noop">;
type ErasedCheckpoint = (arg: CheckpointArg<unknown>) => void | Promise<void>;
type ErasedShutdown = (arg: ShutdownArg<unknown>) => void | Promise<void>;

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
  const checkpointDue = limits.checkpoint_every_ops !== undefined || limits.checkpoint_every_ms !== undefined;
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

const policyOf = (value: unknown): TaintPolicy | undefined =>
  typeof value === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, value) : undefined;

const policyOrFail = (extensionId: string, name: string, declared: unknown): TaintPolicy => {
  const taintPolicy = policyOf(declared);
  if (taintPolicy === undefined) return contractFail(`view ${extensionId}.${name} taint_policy must be aggregate or clean_only`);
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
  assertClosedKeys(raw, ["contract", "doc", "taint_policy", "key", "cursorOf", "query"], `view ${extensionId}.${name}`);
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
  const taintPolicy = policyOrFail(
    extensionId,
    name,
    raw["taint_policy"] === undefined ? contractObj["taint_policy"] : raw["taint_policy"],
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

const plainPolicy = (extensionId: string, name: string, raw: JcsObject): TaintPolicy =>
  raw["taint_policy"] === undefined ? "aggregate" : policyOrFail(extensionId, name, raw["taint_policy"]);

const resolvePlainViewDef = (extensionId: string, name: string, raw: JcsObject): ResolvedViewDef => {
  assertClosedKeys(raw, ["doc", "taint_policy", "key", "cursorOf", "params", "row", "query"], `view ${extensionId}.${name}`);
  const doc = viewDocOf(raw, `view ${extensionId}.${name} doc`);
  const taintPolicy = plainPolicy(extensionId, name, raw);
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
  if (!isFn<ErasedQuery>(queryRaw)) return contractFail(`view ${extensionId}.${name} query must be a function`);
  if (keyRaw === undefined && cursorOfRaw === undefined)
    return contractFail(`view ${extensionId}.${name} requires key or cursorOf so pagination always has a next_cursor`);
  let key: string | undefined;
  if (keyRaw !== undefined) {
    if (typeof keyRaw !== "string" || !rowPropertyNames(row).includes(keyRaw))
      return contractFail(`view ${extensionId}.${name} key must name a row field`);
    key = keyRaw;
  }
  if (cursorOfRaw !== undefined && !isFn<ErasedCursorOf>(cursorOfRaw))
    return contractFail(`view ${extensionId}.${name} cursorOf must be a function`);
  return Object.freeze({
    name,
    doc,
    taint_policy: taintPolicy,
    params,
    row,
    ...(key !== undefined ? { key } : {}),
    ...(isFn<ErasedCursorOf>(cursorOfRaw) ? { cursorOf: cursorOfRaw } : {}),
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
  return Object.freeze({ id, kind: "view", doc, mode, source, limits, lifecycle, views, view_names: Object.freeze(names) });
};

const extensionMethods = (state: BuilderState, next: PhasedNext<BuilderState>): BuilderCore => ({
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

export function viewExtension<TId extends string>(id: TId): ViewExtensionBuilder<TId, unknown, InitialViewPhase> {
  return makePhasedBuilder<BuilderState, BuilderCore, ViewExtensionBuilder<TId, unknown, InitialViewPhase>>(
    { kind: "view", id },
    extensionMethods,
    ["doc", "mode", "source", "limits", "lifecycle", "views", "build"],
    "viewExtension",
  );
}

export function sinkExtension<TId extends string>(id: TId): SinkExtensionBuilder<TId, unknown, InitialSinkPhase> {
  return makePhasedBuilder<BuilderState, BuilderCore, SinkExtensionBuilder<TId, unknown, InitialSinkPhase>>(
    { kind: "sink", id },
    extensionMethods,
    ["doc", "source", "limits", "lifecycle", "build"],
    "sinkExtension",
  );
}

interface ContractOptions {
  readonly query: ErasedQuery;
  readonly keyRaw: unknown;
  readonly cursorOfRaw: unknown;
}

const contractOptionsOf = (raw: JcsObject): ContractOptions => {
  if (hasOwn(raw, "contract")) return contractFail("fromContract options must not carry contract");
  assertClosedKeys(raw, ["doc", "taint_policy", "key", "cursorOf", "query"], "fromContract options");
  const queryRaw = raw["query"];
  if (!isFn<ErasedQuery>(queryRaw)) return contractFail("fromContract options.query must be a function");
  const keyRaw = raw["key"];
  const cursorOfRaw = raw["cursorOf"];
  if (keyRaw === undefined && cursorOfRaw === undefined) return contractFail("fromContract requires key or cursorOf");
  return { query: queryRaw, keyRaw, cursorOfRaw };
};

const fromContractTaint = (raw: JcsObject): TaintPolicy | undefined => {
  const taintRaw = raw["taint_policy"];
  if (taintRaw === undefined) return undefined;
  const taintPolicy = policyOf(taintRaw);
  if (taintPolicy === undefined) return contractFail("fromContract taint_policy must be aggregate or clean_only");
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
    ...(taintPolicy !== undefined ? { taint_policy: taintPolicy } : {}),
    query,
  };
  if (typeof keyRaw === "string") {
    return Object.freeze({
      ...base,
      key: keyRaw,
      ...(isFn<ErasedCursorOf>(cursorOfRaw) ? { cursorOf: cursorOfRaw } : {}),
    });
  }
  if (isFn<ErasedCursorOf>(cursorOfRaw)) return Object.freeze({ ...base, cursorOf: cursorOfRaw });
  return contractFail("fromContract requires key or cursorOf");
}
