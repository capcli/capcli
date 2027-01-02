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
  assertJcsObject,
  contractFail,
  decodeStruct,
  fromEntries,
  hasOwn,
  isArrayOf,
  isJcsObject,
  objectEntries,
  pickOneOf,
  secretPathsCore,
  unwrapSchema,
} from "@capcli/protocol";
import { type PhasedNext, isFn, isSchemaNode, makePhasedBuilder, once, strictStringArray } from "@capcli/sdk";
import type {
  ContractViewDef,
  ErasedLifecycle,
  ExtDocStep,
  ExtKind,
  FromContractOptions,
  PoisonMode,
  ResolvedLimits,
  ResolvedSource,
  ResolvedViewDef,
  SinkExtensionSpec,
  SinkSourceInput,
  StartFrom,
  ViewExtensionSpec,
  ViewLimitsInput,
} from "./ext.types.js";

const POISON_MODES: readonly PoisonMode[] = ["retry", "quarantine", "halt"];
const START_FROM: readonly StartFrom[] = ["beginning", "latest"];
const LOG_MODES: readonly LogMode[] = ["state", "history"];

const objectNodeOf = (node: SchemaNode, label: string): SchemaNode => {
  if (unwrapSchema(node).kind !== "object") return contractFail(`${label} must be an object schema`);
  const secretPaths = secretPathsCore(node, label);
  if (secretPaths.length > 0) contractFail(`${secretPaths[0]} is secret; extension views must not carry secret fields in params or row`);
  return node;
};

const schemaNodeOfDef = (value: unknown, label: string): SchemaNode => {
  const node: unknown = isJcsObject(value) ? value["node"] : undefined;
  if (!isSchemaNode(node)) return contractFail(`${label} requires a SchemaDef from s.object(...)`);
  return objectNodeOf(node, label);
};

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
  readonly build: () => ViewExtensionSpec<string> | SinkExtensionSpec<string>;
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
  if (!isJcsObject(value)) return contractFail(`extension ${state.id} source.meta must be an object`);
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
      max_seen_clean: { kind: "custom", optional: true, decode: posIntOf },
      checkpoint_every_ops: { kind: "custom", optional: true, decode: posIntOf },
      checkpoint_every_ms: { kind: "custom", optional: true, decode: posIntOf },
    },
    { label: "limits" },
  );
  if (state.kind === "sink" && (spec.max_query_ms !== undefined || spec.max_view_rows !== undefined || spec.max_seen_clean !== undefined))
    return contractFail(`sink extension ${state.id} must not set max_query_ms, max_view_rows, or max_seen_clean`);
  return Object.freeze({
    max_query_ms: spec.max_query_ms ?? 250,
    max_view_rows: spec.max_view_rows ?? 200,
    max_seen_clean: spec.max_seen_clean ?? 100_000,
    ...(spec.checkpoint_every_ops !== undefined ? { checkpoint_every_ops: spec.checkpoint_every_ops } : {}),
    ...(spec.checkpoint_every_ms !== undefined ? { checkpoint_every_ms: spec.checkpoint_every_ms } : {}),
  });
};

const lifecycleFn = <T>(state: BuilderState, key: string) => ({
  kind: "custom" as const,
  required_message: `extension ${state.id} lifecycle.${key} must be a function`,
  decode: (value: unknown): T => (isFn<T>(value) ? value : contractFail(`extension ${state.id} lifecycle.${key} must be a function`)),
});

const assertCheckpointFn = (state: BuilderState, limits: ResolvedLimits, on_checkpoint: ErasedLifecycle["on_checkpoint"]): void => {
  const checkpointDue = limits.checkpoint_every_ops !== undefined || limits.checkpoint_every_ms !== undefined;
  if (checkpointDue && on_checkpoint === undefined)
    contractFail(`extension ${state.id} sets a checkpoint limit and must provide lifecycle.on_checkpoint`);
};

const resolveLifecycle = (state: BuilderState, limits: ResolvedLimits): ErasedLifecycle => {
  if (!isJcsObject(state.lifecycle)) return contractFail(`extension ${state.id} missing .lifecycle()`);
  const spec = decodeStruct(
    state.lifecycle,
    {
      open: lifecycleFn<ErasedLifecycle["open"]>(state, "open"),
      on_batch: lifecycleFn<ErasedLifecycle["on_batch"]>(state, "on_batch"),
      on_rebuild: { ...lifecycleFn<NonNullable<ErasedLifecycle["on_rebuild"]>>(state, "on_rebuild"), optional: true as const },
      on_bundle_change: {
        ...lifecycleFn<NonNullable<ErasedLifecycle["on_bundle_change"]>>(state, "on_bundle_change"),
        optional: true as const,
      },
      on_checkpoint: { ...lifecycleFn<NonNullable<ErasedLifecycle["on_checkpoint"]>>(state, "on_checkpoint"), optional: true as const },
      shutdown: { ...lifecycleFn<NonNullable<ErasedLifecycle["shutdown"]>>(state, "shutdown"), optional: true as const },
    },
    { label: "lifecycle" },
  );
  if (state.kind === "sink" && (spec.on_rebuild !== undefined || spec.on_bundle_change !== undefined))
    return contractFail(`sink extension ${state.id} must not set on_rebuild or on_bundle_change`);
  assertCheckpointFn(state, limits, spec.on_checkpoint);
  return Object.freeze({
    open: spec.open,
    on_batch: spec.on_batch,
    ...(spec.on_rebuild !== undefined ? { on_rebuild: spec.on_rebuild } : {}),
    ...(spec.on_bundle_change !== undefined ? { on_bundle_change: spec.on_bundle_change } : {}),
    ...(spec.on_checkpoint !== undefined ? { on_checkpoint: spec.on_checkpoint } : {}),
    ...(spec.shutdown !== undefined ? { shutdown: spec.shutdown } : {}),
  });
};

const policyOrFail = (extensionId: string, name: string, declared: unknown): TaintPolicy => {
  const taintPolicy = typeof declared === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, declared) : undefined;
  if (taintPolicy === undefined) return contractFail(`view ${extensionId}.${name} taint_policy must be aggregate or clean_only`);
  return taintPolicy;
};

const viewDocOf = (obj: JcsObject, label: string): string => {
  const doc = obj["doc"];
  return typeof doc === "string" && doc.length > 0 ? doc : contractFail(`${label} must be a non-empty string`);
};

const contractNameOf = (contractObj: JcsObject, extensionId: string, name: string, key: string): string => {
  const value = contractObj[key];
  return typeof value === "string" ? value : contractFail(`view ${extensionId}.${name} contract provider/view must be strings`);
};

const optDocOf = (obj: JcsObject, label: string): string | undefined => (obj["doc"] === undefined ? undefined : viewDocOf(obj, label));

const resolveContractViewDef = (extensionId: string, name: string, raw: JcsObject, contractRaw: unknown): ResolvedViewDef => {
  assertClosedKeys(raw, ["contract", "doc", "taint_policy", "key", "cursor_of", "query"], `view ${extensionId}.${name}`);
  if (!isJcsObject(contractRaw)) return contractFail(`view ${extensionId}.${name} contract must be an ExternalViewSpec`);
  const contractObj = assertJcsObject(contractRaw);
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
  const doc = optDocOf(raw, `view ${extensionId}.${name} doc`) ?? contractDoc;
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

const resolvePlainViewDef = (extensionId: string, name: string, raw: JcsObject): ResolvedViewDef => {
  assertClosedKeys(raw, ["doc", "taint_policy", "key", "cursor_of", "params", "row", "query"], `view ${extensionId}.${name}`);
  const doc = viewDocOf(raw, `view ${extensionId}.${name} doc`);
  const taintPolicy = raw["taint_policy"] === undefined ? "aggregate" : policyOrFail(extensionId, name, raw["taint_policy"]);
  const params = schemaNodeOfDef(raw["params"], `view ${extensionId}.${name} params`);
  const row = schemaNodeOfDef(raw["row"], `view ${extensionId}.${name} row`);
  return finishViewDef(extensionId, name, raw, doc, taintPolicy, params, row, undefined);
};

const resolveViewDef = (extensionId: string, name: string, raw: unknown): ResolvedViewDef => {
  assertEntityId(name, "view name");
  if (!isJcsObject(raw)) return contractFail(`view ${extensionId}.${name} must be an object`);
  const obj = assertJcsObject(raw);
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
  const cursorRaw = raw["cursor_of"];
  const queryRaw = raw["query"];
  if (!isFn<ResolvedViewDef["query"]>(queryRaw)) return contractFail(`view ${extensionId}.${name} query must be a function`);
  if (keyRaw === undefined && cursorRaw === undefined)
    return contractFail(`view ${extensionId}.${name} requires key or cursor_of so pagination always has a next_cursor`);
  let key: string | undefined;
  if (keyRaw !== undefined) {
    const unwrappedRow = unwrapSchema(row);
    if (typeof keyRaw !== "string" || unwrappedRow.kind !== "object" || !Object.keys(unwrappedRow.properties).includes(keyRaw))
      return contractFail(`view ${extensionId}.${name} key must name a row field`);
    key = keyRaw;
  }
  if (cursorRaw !== undefined && !isFn<NonNullable<ResolvedViewDef["cursor_of"]>>(cursorRaw))
    return contractFail(`view ${extensionId}.${name} cursor_of must be a function`);
  return Object.freeze({
    name,
    doc,
    taint_policy: taintPolicy,
    params,
    row,
    ...(key !== undefined ? { key } : {}),
    ...(isFn<NonNullable<ResolvedViewDef["cursor_of"]>>(cursorRaw) ? { cursor_of: cursorRaw } : {}),
    query: queryRaw,
    ...(contract !== undefined ? { contract } : {}),
  });
};

const buildSpec = (state: BuilderState): ViewExtensionSpec<string> | SinkExtensionSpec<string> => {
  const id = assertEntityId(state.id, "extension id");
  const doc =
    typeof state.doc === "string" && state.doc.length > 0 ? state.doc : contractFail(`extension ${id} doc must be a non-empty string`);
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
    if (!isJcsObject(resolved))
      return contractFail(`view extension ${state.id} views must be an object or a define callback returning an object`);
    return next({ views: once(state.views, "views", resolved) });
  },
  build: (): ViewExtensionSpec<string> | SinkExtensionSpec<string> => buildSpec(state),
});

export function viewExtension<TId extends string>(id: TId): ExtDocStep<"view", TId> {
  return makePhasedBuilder<BuilderState, BuilderCore, ExtDocStep<"view", TId>>(
    { kind: "view", id },
    extensionMethods,
    ["doc", "mode", "source", "limits", "lifecycle", "views", "build"],
    "viewExtension",
  );
}

export function sinkExtension<TId extends string>(id: TId): ExtDocStep<"sink", TId> {
  return makePhasedBuilder<BuilderState, BuilderCore, ExtDocStep<"sink", TId>>(
    { kind: "sink", id },
    extensionMethods,
    ["doc", "source", "limits", "lifecycle", "build"],
    "sinkExtension",
  );
}

interface ContractOptions {
  readonly query: ResolvedViewDef["query"];
  readonly keyRaw: unknown;
  readonly cursorRaw: unknown;
}

const contractOptionsOf = (raw: JcsObject): ContractOptions => {
  if (hasOwn(raw, "contract")) return contractFail("fromContract options must not carry contract");
  assertClosedKeys(raw, ["doc", "taint_policy", "key", "cursor_of", "query"], "fromContract options");
  const queryRaw = raw["query"];
  if (!isFn<ResolvedViewDef["query"]>(queryRaw)) return contractFail("fromContract options.query must be a function");
  const keyRaw = raw["key"];
  const cursorRaw = raw["cursor_of"];
  if (keyRaw === undefined && cursorRaw === undefined) return contractFail("fromContract requires key or cursor_of");
  return { query: queryRaw, keyRaw, cursorRaw };
};

const fromContractTaint = (raw: JcsObject): TaintPolicy | undefined => {
  const taintRaw = raw["taint_policy"];
  if (taintRaw === undefined) return undefined;
  const taintPolicy = typeof taintRaw === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, taintRaw) : undefined;
  if (taintPolicy === undefined) return contractFail("fromContract taint_policy must be aggregate or clean_only");
  return taintPolicy;
};

export function fromContract<THandle>(spec: ExternalViewSpec, options: FromContractOptions<THandle>): ContractViewDef<THandle> {
  if (!isJcsObject(spec) || !isJcsObject(options)) return contractFail("fromContract requires an ExternalViewSpec and options");
  const raw = assertJcsObject(options);
  const { query, keyRaw, cursorRaw } = contractOptionsOf(raw);
  const doc = optDocOf(raw, "fromContract doc");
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
      ...(isFn<NonNullable<ResolvedViewDef["cursor_of"]>>(cursorRaw) ? { cursor_of: cursorRaw } : {}),
    });
  }
  if (isFn<NonNullable<ResolvedViewDef["cursor_of"]>>(cursorRaw)) return Object.freeze({ ...base, cursor_of: cursorRaw });
  return contractFail("fromContract requires key or cursor_of");
}
