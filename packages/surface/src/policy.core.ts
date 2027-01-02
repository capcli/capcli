import { type ModuleEntityKind, moduleFieldsOfCore } from "@capcli/engine";
import {
  type CapcliVerb,
  type CliCommandSpec,
  type CliFlagSpec,
  DiagCode,
  type DiagnosticCode,
  type DiagnosticOptions,
  FROZEN_LIMITS,
  type InspectCommandOptions,
  type JcsObject,
  type JcsValue,
  type ParsedCommand,
  type RegistryJson,
  type RpcErrorPayload,
  type VerbResult,
  type ViewPagination,
  type ViewSpec,
  assertClosedKeys,
  assertStrictJcs,
  canonicalizeJcs,
  cmpLex,
  contractFail,
  createCapcliError,
  errorMessageOfCore,
  findCliFlagSpec,
  getDotPath,
  isArrayOf,
  isJcsObject,
  isModuleIdQualifiedCore,
  normalizeDotPath,
  optInt,
  optStr,
  optStrArr,
  parseJcs,
  parseKeysetCursor,
  parseRootConfig,
  parseSignalTarget,
  parseTargetPrefix,
  resolveCommandSpec,
  resolvePartition,
  stripBearerPrefix,
  stripUndefined,
  validateCliFlagValueCore,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject } from "@dyffr/contracts";
import type { CommandRunOutcome, InspectTargetResolution } from "./surface.types.js";

export const fail: (code: DiagnosticCode, remedy: string, extra?: DiagnosticOptions) => never = (code, remedy, extra) => {
  throw createCapcliError({ code, remedy, ...extra });
};

export const upstreamLineError = (err: unknown): RpcErrorPayload => ({
  code: DiagCode.E_IO_UPSTREAM,
  message: errorMessageOfCore(err),
  retryable: false,
});

export const verbOk = (
  verb: CapcliVerb,
  data: VerbResult["data"],
  next_command: string,
  extra: {
    readonly state_modified?: boolean | undefined;
    readonly client_files?: VerbResult["client_files"];
    readonly render_entities?: VerbResult["render_entities"];
    readonly sync_frame?: VerbResult["sync_frame"];
    readonly presentation?: VerbResult["presentation"];
  } = {},
): VerbResult => ({
  ok: true,
  verb,
  state_modified: extra.state_modified === true,
  data,
  ...(extra.client_files !== undefined ? { client_files: extra.client_files } : {}),
  ...(extra.render_entities !== undefined ? { render_entities: extra.render_entities } : {}),
  ...(extra.sync_frame !== undefined ? { sync_frame: extra.sync_frame } : {}),
  ...(extra.presentation !== undefined ? { presentation: extra.presentation } : {}),
  next_command,
});

export function normalizeTurnsLimitCore(raw: number | undefined): number {
  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
  assertLimitCore(raw);
  return raw;
}

const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = [
  "turn",
  "corr",
  "session",
  "view",
  "resource_meta",
  "view_meta",
];

export function assertSyncFlagsAllowedCore(
  verb: CapcliVerb,
  wireArgs: JsonObject,
  sync: AxisFlags,
  inspectKind?: InspectTargetResolution["kind"],
): void {
  if (sync.ifState !== undefined) {
    if (verb !== "emit") fail(DiagCode.E_CONTRACT_VIOLATION, `--if-state is invalid for ${verb}; valid on: emit`);
  }
  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
  if (!hasViewSync) return;
  if (verb === "query") return;
  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
  fail(
    DiagCode.E_CONTRACT_VIOLATION,
    `sync flags are invalid for ${verb}; valid on query, status --caps/--attention, view-backed inspect, inspect --turns`,
  );
}

export function assertInspectFlagApplicabilityCore(
  kind: InspectTargetResolution["kind"],
  opts: InspectCommandOptions,
  sync?: AxisFlags,
): void {
  if (opts.for_permit !== undefined && kind !== "cell") fail(DiagCode.E_CONTRACT_VIOLATION, "--for is only valid on inspect <cell>");
  if (opts.for_permit !== undefined && opts.turns)
    fail(DiagCode.E_CONTRACT_VIOLATION, "--for is invalid with --turns; --for applies to inspect <cell>");
  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
    fail(DiagCode.E_CONTRACT_VIOLATION, `--turns is invalid for inspect ${kind} target`);
  }
  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
    fail(DiagCode.E_CONTRACT_VIOLATION, "--within, --outcome, and --limit require --turns");
  }
  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
}

export function resolveMirrorUriCore(
  explicitMirror: string | undefined,
  envMirror: string | undefined,
  rootConfigJson: string | null,
): string | undefined {
  const fromFlag = explicitMirror !== undefined && explicitMirror.length > 0 ? explicitMirror : undefined;
  if (fromFlag === undefined && envMirror !== undefined && envMirror.length === 0)
    fail(DiagCode.E_CONTRACT_VIOLATION, "CAPCLI_MIRROR is empty; set s3://<bucket>[/<prefix>], none, or unset it", { culprit: "caller" });
  const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
  const fromRoot = parseRootConfig(rootConfigJson)?.mirror;
  const chosen = fromFlag ?? fromEnv ?? fromRoot;
  return chosen === "none" ? undefined : chosen;
}

export function resolveTransportAuthTokenCore(
  remote: boolean | undefined,
  authHeader: string | undefined,
  optionsPermit: string | undefined,
  depsPermitToken: string | undefined,
): string | undefined {
  return stripBearerPrefix(authHeader) ?? optionsPermit ?? (remote === true ? undefined : depsPermitToken);
}

export function resolveTransportCommandSpecCore(command: string): CliCommandSpec {
  const cmdSpec = resolveCommandSpec(command);
  if (cmdSpec === undefined || (cmdSpec.kind !== "query" && cmdSpec.kind !== "mutate")) {
    fail(DiagCode.E_CONTRACT_VIOLATION, `unsupported transport command ${command}`);
  }
  return cmdSpec;
}

export const okTransportOutcomeCore = (result: VerbResult, parsed: ParsedCommand, effectiveTty: boolean): CommandRunOutcome => ({
  kind: "ok",
  result,
  opts: parsed.options,
  effectiveTty,
});

export function assertKnownSlice(known: ReadonlySet<string>, sliceCell: string): void {
  if (sliceCell.length === 0 || known.has(sliceCell)) return;
  fail(
    DiagCode.E_CONTRACT_VIOLATION,
    `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
    { culprit: "caller" },
  );
}

export function moduleIdsOfRegistryCore(registry: RegistryJson | null): readonly string[] {
  return (registry?.modules ?? []).map((entry) => entry.id).sort(cmpLex);
}

export function qualifiedModuleOwnerCore(registry: RegistryJson | null, entityId: string): string | undefined {
  if (!isModuleIdQualifiedCore(entityId)) return undefined;
  const owner = entityId.slice(0, entityId.indexOf("__"));
  return moduleIdsOfRegistryCore(registry).includes(owner) ? owner : undefined;
}

export const entityModuleOwnerCore = (registry: RegistryJson | null, kind: ModuleEntityKind, entityId: string): string | undefined =>
  moduleFieldsOfCore(registry, kind, entityId).module;

const isPrivateEntityCore = (registry: RegistryJson | null, kind: ModuleEntityKind, entityId: string, exists: boolean): boolean =>
  exists && moduleFieldsOfCore(registry, kind, entityId).visibility === "private";

export const isPrivateCellCore = (registry: RegistryJson | null, cellId: string): boolean =>
  isPrivateEntityCore(registry, "cells", cellId, registry?.cells[cellId] !== undefined);

export function isPrivateViewCore(registry: RegistryJson | null, viewId: string): boolean {
  if (registry?.views[viewId] !== undefined) return isPrivateEntityCore(registry, "views", viewId, true);
  return isPrivateEntityCore(registry, "external_views", viewId, registry?.external_views?.[viewId] !== undefined);
}

export const isPrivateResourceCore = (registry: RegistryJson | null, resourceId: string): boolean =>
  isPrivateEntityCore(registry, "resources", resourceId, registry?.resources[resourceId] !== undefined);

const assertExternalCallableCore = (kind: string, entityId: string, isPrivate: boolean): void => {
  if (isPrivate)
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `private module ${kind} ${JSON.stringify(entityId)} is not callable from external or cross-module callers; emit/query a public export instead`,
      { culprit: "caller" },
    );
};

export const assertExternalCellCallableCore = (registry: RegistryJson | null, cellId: string): void =>
  assertExternalCallableCore("cell", cellId, isPrivateCellCore(registry, cellId));

export const assertExternalViewQueryableCore = (registry: RegistryJson | null, viewId: string): void =>
  assertExternalCallableCore("view", viewId, isPrivateViewCore(registry, viewId));

export const assertExternalResourceCallableCore = (registry: RegistryJson | null, resourceId: string): void =>
  assertExternalCallableCore("resource", resourceId, isPrivateResourceCore(registry, resourceId));

export function assertKnownModuleCore(registry: RegistryJson | null, moduleId: string): void {
  if (moduleIdsOfRegistryCore(registry).includes(moduleId)) return;
  fail(
    DiagCode.E_CONTRACT_VIOLATION,
    `unknown --module ${JSON.stringify(moduleId)}; known modules: ${moduleIdsOfRegistryCore(registry).join(", ") || "(none)"}`,
    { culprit: "caller" },
  );
}

export function assertKnownSliceOrModuleCore(knownCells: ReadonlySet<string>, knownModules: ReadonlySet<string>, slice: string): void {
  if (slice.length === 0 || knownCells.has(slice) || knownModules.has(slice)) return;
  fail(
    DiagCode.E_CONTRACT_VIOLATION,
    `unknown --slice ${JSON.stringify(slice)}; known cells: ${[...knownCells].sort(cmpLex).join(", ") || "(none)"}; known modules: ${[...knownModules].sort(cmpLex).join(", ") || "(none)"}`,
    { culprit: "caller" },
  );
}

const NAMESPACE_WILDCARD_RE = /^(emit|view|io|approve):([a-z][a-z0-9_]*)__(\*.*|\*\..*)$/;

export function assertGrantableModuleRightCore(registry: RegistryJson | null, right: string): void {
  const wildcardModule = NAMESPACE_WILDCARD_RE.exec(right)?.[2];
  if (wildcardModule !== undefined)
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `module namespace wildcard right ${JSON.stringify(right)} is not grantable; grant explicit public exports only, never ${JSON.stringify(`${right.split(":")[0]}:${wildcardModule}__*`)}`,
      { culprit: "caller" },
    );
  if (registry === null) return;
  const tokens = right.split(/[:.]/).filter((token) => token.length > 0 && token !== "*");
  const privateToken = tokens.some(
    (token) => isPrivateCellCore(registry, token) || isPrivateViewCore(registry, token) || isPrivateResourceCore(registry, token),
  );
  const externalHit = Object.keys(registry.external_views ?? {}).some(
    (externalId) => right === `view:${externalId}` && isPrivateViewCore(registry, externalId),
  );
  if (privateToken || externalHit)
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `private module target in right ${JSON.stringify(right)} is not grantable; grant explicit public exports only`,
      { culprit: "caller" },
    );
}

export function assertStatusModuleSliceCore(
  registry: RegistryJson | null,
  opts: { readonly module?: string | undefined; readonly slice?: string | undefined },
): void {
  if (opts.module !== undefined) assertKnownModuleCore(registry, opts.module);
  if (opts.slice !== undefined)
    assertKnownSliceOrModuleCore(new Set(Object.keys(registry?.cells ?? {})), new Set(moduleIdsOfRegistryCore(registry)), opts.slice);
}

const RIGHT_RE =
  /^(verify|apply|blob:put|(emit|io):[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*|\.\*)?|(emit|io|view|approve):\*|view:([a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?|resource:[a-z][a-z0-9_]*)|outbox:claim:[a-z][a-z0-9_]*|approve:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*)$/;

export function assertRightGrammarCore(right: string): void {
  if (!RIGHT_RE.test(right))
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `invalid right ${JSON.stringify(right)}; expected verify, apply, blob:put, emit:<cell>.<msg|*>, io:<resource>.<op>, view:<view>, view:<provider>.<view>, view:journal, view:resource:<id>, outbox:claim:<resource>, or approve:<name>[.<name>]; bare * is root-only and not grantable`,
      { culprit: "caller" },
    );
}

const specForFlag = (flag: string): CliFlagSpec => {
  const verbs: readonly CapcliVerb[] = ["status", "inspect", "query", "emit", "init", "verify"];
  const spec = verbs.reduce<CliFlagSpec | undefined>((found, verb) => found ?? findCliFlagSpec(verb, flag), undefined);
  if (spec === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown flag ${flag}`, { culprit: "caller" });
  return spec;
};

function assertAfterCursorCore(raw: string): void {
  validateCliFlagValueCore(specForFlag("--after"), raw);
}

export function parseAfterCursorCore(
  viewId: string,
  entry: ViewSpec,
  after: string | undefined,
): { readonly key: string | undefined; readonly priority: number | undefined } {
  if (after === undefined) return { key: undefined, priority: undefined };
  assertAfterCursorCore(after);
  if (entry.priority_col !== undefined) {
    const cursor = parseKeysetCursor(after);
    if (cursor === null || cursor.priority === null || cursor.key.length === 0)
      fail(
        DiagCode.E_CONTRACT_VIOLATION,
        `invalid --after cursor ${JSON.stringify(after)} for priority view ${viewId}; expected the next_cursor value from a prior page (<${entry.priority_col}>:<${entry.key_col}>)`,
        { culprit: "caller" },
      );
    return { key: cursor.key, priority: cursor.priority };
  }
  const keyCol = entry.columns.find((col) => col.name === entry.key_col);
  if (keyCol !== undefined && (keyCol.type === "int" || keyCol.type === "number") && !/^-?\d+(?:\.\d+)?$/.test(after))
    fail(
      DiagCode.E_CONTRACT_VIOLATION,
      `invalid --after cursor ${JSON.stringify(after)} for view ${viewId}; expected a numeric ${entry.key_col} next_cursor from a prior page`,
      { culprit: "caller" },
    );
  return { key: after, priority: undefined };
}

export function assertBudgetCore(raw: number): void {
  validateCliFlagValueCore(specForFlag("--budget"), raw);
}

function assertLimitCore(raw: number): void {
  validateCliFlagValueCore(specForFlag("--limit"), raw);
}

export function assertFieldsKnownCore(viewId: string, fields: readonly string[] | undefined, entry: ViewSpec): void {
  if (fields === undefined) return;
  const columns = new Set(entry.columns.map((col) => col.name));
  for (const field of fields) {
    if (!columns.has(field))
      fail(
        DiagCode.E_CONTRACT_VIOLATION,
        `unknown --fields field ${JSON.stringify(field)} for view ${viewId}; valid fields: ${[...columns].join(", ")}`,
        { culprit: "caller" },
      );
  }
}

function resolvePayloadStringPath(payload: JcsObject, pathExpr: string): string | undefined {
  const clean = normalizeDotPath(pathExpr.startsWith("$.") ? pathExpr.slice(2) : pathExpr);
  const hit = getDotPath(payload, clean);
  if (!hit.found) return undefined;
  if (typeof hit.value === "string" && hit.value.length > 0) return hit.value;
  return typeof hit.value === "number" && Number.isFinite(hit.value) ? String(hit.value) : undefined;
}

type CellEntry = RegistryJson["cells"][string];
type ParsedCellTarget = Extract<ReturnType<typeof parseTargetPrefix>, { readonly kind: "cell" }>;

function resolveRefEdgeKey(payload: JcsObject, cell: CellEntry, keyCell: string, msg_name: string): string | undefined {
  const msgPrefix = msg_name.length > 0 ? `$.${msg_name}.` : "";
  const refEdge =
    (msgPrefix.length > 0 ? cell.refs.find((r) => r.target_cell === keyCell && r.path.startsWith(msgPrefix)) : undefined) ??
    cell.refs.find((r) => r.target_cell === keyCell);
  const cleanPath =
    refEdge !== undefined && msgPrefix.length > 0 && refEdge.path.startsWith(msgPrefix)
      ? refEdge.path.slice(msgPrefix.length)
      : refEdge?.path;
  return cleanPath !== undefined ? resolvePayloadStringPath(payload, cleanPath) : undefined;
}

function resolveKeyCellRefKey(
  payload: JcsObject,
  parsed: ParsedCellTarget,
  viewEntry: ViewSpec,
  cell: CellEntry | undefined,
): string | undefined {
  if (viewEntry.key_cell === undefined || viewEntry.key_cell === parsed.cell_id || cell === undefined) return undefined;
  return resolveRefEdgeKey(payload, cell, viewEntry.key_cell, parsed.msg_name);
}

export function extractFenceTargetKeyCore(target: string, payload: JcsObject, viewEntry: ViewSpec, registry: RegistryJson | null): string {
  if (target.length === 0) return target;
  let parsed: ReturnType<typeof parseTargetPrefix>;
  try {
    parsed = parseSignalTarget(target);
  } catch {
    parsed = parseTargetPrefix(target);
  }
  if (parsed.kind !== "cell") return target;
  const cell = registry?.cells[parsed.cell_id];
  const refKey = resolveKeyCellRefKey(payload, parsed, viewEntry, cell);
  if (refKey !== undefined) return refKey;
  return resolvePartition({ parsed, concurrency: cell?.concurrency, payload }, "fence").partition_key ?? target;
}

interface LogControlParams {
  readonly scopeKey?: string | undefined;
  readonly cellTypes?: readonly string[] | undefined;
  readonly limit: number;
  readonly maxTaint: "clean" | "untrusted";
}

interface LogSnapshotControlParams extends LogControlParams {
  readonly afterKey?: string | undefined;
}

interface LogTailControlParams extends LogControlParams {
  readonly afterSeq: number;
}

const MAX_LOG_LIMIT = 200;

const assertLogMode = (verb: string, payload: JcsObject): void => {
  const mode = optStr(payload, "mode", { label: `${verb} payload mode` });
  if (mode === "history")
    fail(DiagCode.E_PERMISSION_DENIED, `${verb} mode history is not available on the control RPC; use mode state`, { culprit: "caller" });
  if (mode !== undefined && mode !== "state") contractFail(`${verb} payload mode must be "state"`);
};

const parseCellTypes = (verb: string, payload: JcsObject): readonly string[] | undefined => {
  const cellTypes = optStrArr(payload, "cell_types", { label: `${verb} payload cell_types` });
  if (cellTypes !== undefined && (cellTypes.length === 0 || cellTypes.some((item) => item.length === 0)))
    contractFail(`${verb} payload cell_types must be a non-empty array of non-empty strings`);
  return cellTypes;
};

const parseMaxTaint = (verb: string, payload: JcsObject): "clean" | "untrusted" => {
  const raw = optStr(payload, "max_taint", { label: `${verb} payload max_taint` });
  if (raw !== undefined && raw !== "clean" && raw !== "untrusted") contractFail(`${verb} payload max_taint must be "clean" or "untrusted"`);
  return raw === "untrusted" ? "untrusted" : "clean";
};

const commonFields = (verb: string, payload: JcsObject): LogControlParams => {
  assertLogMode(verb, payload);
  const scopeKey = optStr(payload, "scope_key", { label: `${verb} payload scope_key`, non_empty: true });
  const cellTypes = parseCellTypes(verb, payload);
  return {
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    ...(cellTypes !== undefined ? { cellTypes } : {}),
    limit: optInt(payload, "limit", { label: `${verb} payload limit`, min: 1, max: MAX_LOG_LIMIT }) ?? MAX_LOG_LIMIT,
    maxTaint: parseMaxTaint(verb, payload),
  };
};

export function parseLogSnapshotPayloadCore(payload: JcsObject): LogSnapshotControlParams {
  const verb = "log.snapshot";
  assertClosedKeys(payload, ["mode", "scope_key", "cell_types", "limit", "max_taint", "after_key"], `${verb} payload`, {});
  const afterKey = optStr(payload, "after_key", { label: `${verb} payload after_key`, non_empty: true });
  return { ...commonFields(verb, payload), ...(afterKey !== undefined ? { afterKey } : {}) };
}

export function parseLogTailPayloadCore(payload: JcsObject): LogTailControlParams {
  const verb = "log.tail";
  assertClosedKeys(payload, ["mode", "scope_key", "cell_types", "limit", "max_taint", "after_seq"], `${verb} payload`, {});
  return { ...commonFields(verb, payload), afterSeq: optInt(payload, "after_seq", { label: `${verb} payload after_seq`, min: 0 }) ?? 0 };
}

export function toJcsObjectCore<T extends Partial<Record<keyof T, unknown>>>(value: T): JcsObject {
  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
  if (!isJcsObject(jcs)) fail(DiagCode.E_CONTRACT_VIOLATION, "expected JCS object payload");
  return jcs;
}

export function withFrameMetaCore(json: string, viewId: string, pagination: ViewPagination, meta: JcsObject = {}): string {
  try {
    const parsed = parseJcs(json);
    if (isJcsObject(parsed)) {
      return canonicalizeJcs({
        ...meta,
        ...parsed,
        ...(isArrayOf(parsed["entities"]) && parsed["items"] === undefined ? { items: parsed["entities"] } : {}),
        view: viewId,
        pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor },
      });
    }
  } catch {
    return json;
  }
  return json;
}

const boundaryCursorCore = (parsed: JcsObject, after: string, priorityCol?: string, keyCol?: string): string => {
  if (priorityCol === undefined || keyCol === undefined || /^-?\d+(?:\.\d+)?:/.test(after)) return after;
  const entities = isArrayOf(parsed["entities"]) ? parsed["entities"] : [];
  const shown = entities.filter(isJcsObject);
  const match = shown.find((e) => String(e[keyCol]) === after) ?? shown.at(-1);
  const priority = match?.[priorityCol];
  return typeof priority === "number" ? `${priority}:${after}` : after;
};

export function mergeBoundaryPaginationCore(
  json: string,
  pagination: ViewPagination,
  priorityCol?: string,
  keyCol?: string,
): ViewPagination {
  try {
    const parsed = parseJcs(json);
    if (!isJcsObject(parsed)) return pagination;
    const boundary = parsed["boundary"];
    if (!isJcsObject(boundary) || boundary["has_more"] !== true) return pagination;
    const after = boundary["after"];
    if (typeof after !== "string" || after.length === 0) return { has_more: true, next_cursor: pagination.next_cursor };
    return { has_more: true, next_cursor: boundaryCursorCore(parsed, after, priorityCol, keyCol) };
  } catch {
    return pagination;
  }
}

export function withCursorFooterCore(text: string, pagination: ViewPagination): string {
  return pagination.has_more && pagination.next_cursor !== null && text.length > 0
    ? `${text}\n> next_cursor=${pagination.next_cursor}`
    : text;
}
