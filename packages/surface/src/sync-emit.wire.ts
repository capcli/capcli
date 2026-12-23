import { mapViewSigCode } from "@capcli/client";
import { DiagCode } from "@capcli/protocol";
import type { DiagnosticCode, RegistryViewEntry, ViewFenceSpec } from "@capcli/protocol";
import type { ViewOptions } from "@dyffr/codec";
import {
  type CompiledEntityPolicy,
  type CryptoProvider,
  type EntityRecord,
  type FieldsRegistry,
  type JsonObject,
  type ParsedToken,
  type ProtocolVersion,
  type ScopeMetadata,
  ViewSigError,
} from "@dyffr/contracts";
import { assertScopeCompatible, assertVisible, createFieldsRegistry, decodeFieldsTag } from "@dyffr/viewsig";
import { isDefaultViewIdCore } from "./default-views.core.js";
import type { CachedBaselineRecord, EmitPreFlightResult, SyncDbHandle, SyncScopeMeta, SyncSnapshotPayload } from "./dyffr.types.js";
import { mergeFenceFieldsCore } from "./sync-entity-policy.core.js";
import { buildAuthzIdentityKeyCore, buildQueryFiltersCore } from "./sync-scope-meta.core.js";
import { buildSyncScopeMeta, isStaleBaseline, saveSyncState } from "./sync-scope.wire.js";

function resolveWindowVisible(
  meta: SyncScopeMeta,
  tok: ParsedToken,
  targetKey: string,
  fieldsRegistry: FieldsRegistry,
  entities: readonly EntityRecord[] | null,
): boolean | undefined {
  if (tok.viewSig === null || (tok.viewSig.afterKey === undefined && tok.viewSig.cutKey === undefined)) return undefined;
  if (entities === null) return false;
  return meta.codec.checkWindow({ entities, viewSig: tok.viewSig, fieldsRegistry, targetKey }) === "in";
}

function tryAssertVisible(
  policy: CompiledEntityPolicy<EntityRecord>,
  viewSig: ParsedToken["viewSig"],
  opts: {
    readonly targetKey: string;
    readonly requiredFields: readonly string[];
    readonly fieldsRegistry: FieldsRegistry;
    readonly inWindow: boolean | undefined;
  },
): ViewSigError | null {
  try {
    assertVisible(policy, viewSig, opts);
    return null;
  } catch (err) {
    if (err instanceof ViewSigError) return err;
    throw err;
  }
}

interface DivergenceInput {
  readonly meta: SyncScopeMeta;
  readonly tok: ParsedToken;
  readonly scopeMeta: ScopeMetadata;
  readonly entry: RegistryViewEntry;
  readonly fieldsRegistry: FieldsRegistry;
  readonly prevRecord: CachedBaselineRecord | null;
  readonly currItems: readonly JsonObject[];
  readonly currState: string;
  readonly currentCas: string;
  readonly readEpoch: number;
  readonly activeBundleSha: string;
  readonly syncDb: SyncDbHandle;
  readonly code: DiagnosticCode;
  readonly message: string;
}

function buildDivergenceResult(input: DivergenceInput): EmitPreFlightResult {
  const {
    meta,
    tok,
    scopeMeta,
    entry,
    fieldsRegistry,
    prevRecord,
    currItems,
    currState,
    currentCas,
    readEpoch,
    activeBundleSha,
    syncDb,
    code,
    message,
  } = input;
  const prev =
    prevRecord !== null && !isStaleBaseline(prevRecord, activeBundleSha) && tok.viewSig !== null
      ? { state: tok.state, cas: tok.cas, entities: prevRecord.entities, viewSig: tok.viewSig, fieldsRegistry }
      : null;
  const view: ViewOptions = {
    format: "compact",
    fields: mergeFenceFieldsCore(
      tok.viewSig?.fieldsTag !== undefined
        ? (decodeFieldsTag(meta.policy.knownPaths, tok.viewSig.fieldsTag, fieldsRegistry) ?? undefined)
        : undefined,
      entry,
    ),
    fieldsRegistry,
  };
  const divFrame = meta.codec.frame({
    scope: scopeMeta.scope,
    prev,
    curr: { state: currState, cas: currentCas, entities: currItems },
    view,
    forceSnapshot: false,
    hasAttestation: false,
  });
  saveSyncState({
    syncDb,
    scopeMeta,
    fieldsEntry: divFrame.fieldsEntry,
    stateDigest: currState,
    cas: currentCas,
    entities: currItems,
    readEpoch,
    bundleSha: activeBundleSha,
  });
  return { ok: false, code, message, divergenceText: divFrame.text, nextToken: divFrame.token };
}

function buildEmitWindow(
  tok: ParsedToken,
  entry: RegistryViewEntry,
): { readonly key_cell?: string; readonly after_key?: string; readonly cut_key?: string } | undefined {
  if (tok.viewSig?.afterKey === undefined && tok.viewSig?.cutKey === undefined) return undefined;
  return {
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(tok.viewSig.afterKey !== undefined ? { after_key: tok.viewSig.afterKey } : {}),
    ...(tok.viewSig.cutKey !== undefined ? { cut_key: tok.viewSig.cutKey } : {}),
  };
}

function buildEmitViewFence(
  tok: ParsedToken,
  scopeMeta: ScopeMetadata,
  entry: RegistryViewEntry,
  params: JsonObject,
  resultSha256: string | undefined,
): ViewFenceSpec | undefined {
  if (resultSha256 === undefined || isDefaultViewIdCore(scopeMeta.command)) return undefined;
  const window = buildEmitWindow(tok, entry);
  return {
    view_id: scopeMeta.command,
    params,
    expected_result_sha256: resultSha256,
    ...(window !== undefined ? { window } : {}),
  };
}

function resolveDivergenceCodeMessage(input: {
  readonly visErr: ViewSigError | null;
  readonly targetVisible: boolean;
  readonly tok: ParsedToken;
  readonly currentCas: string;
  readonly targetKey: string;
  readonly command: string;
}): { readonly code: DiagnosticCode; readonly message: string } {
  const { visErr, targetVisible, tok, currentCas, targetKey, command } = input;
  if (visErr !== null) return { code: mapViewSigCode(visErr.code), message: visErr.message };
  if (targetVisible) return { code: DiagCode.E_STALE_FENCE, message: `fenced state drifted from ${tok.cas} to ${currentCas}` };
  return { code: DiagCode.E_HIDDEN_TARGET, message: `target ${targetKey} not visible in fenced view ${command}` };
}

interface CheckEmitIfStateInput {
  readonly protocolVer: ProtocolVersion;
  readonly tok: ParsedToken;
  readonly scopeMeta: ScopeMetadata;
  readonly entry: RegistryViewEntry;
  readonly principal: string;
  readonly scopeKey: string;
  readonly params: JsonObject;
  readonly crypto: CryptoProvider;
  readonly targetKey: string;
  readonly requiredFields: readonly string[];
  readonly currentCas: string;
  readonly activeBundleSha: string;
  readonly syncDb: SyncDbHandle;
  readonly loadSnapshot: () => SyncSnapshotPayload;
}

export async function checkEmitIfState(input: CheckEmitIfStateInput): Promise<EmitPreFlightResult> {
  const {
    protocolVer,
    tok,
    scopeMeta,
    entry,
    principal,
    scopeKey,
    params,
    crypto,
    targetKey,
    requiredFields,
    currentCas,
    activeBundleSha,
    syncDb,
    loadSnapshot,
  } = input;
  const meta = buildSyncScopeMeta({ protocolVer, entry, viewId: scopeMeta.command, principal, scopeKey, params, crypto });
  await assertScopeCompatible({
    tokenScope: tok.scope,
    defaultReadScope: meta.scope,
    expectedWriteScopeFilters: buildQueryFiltersCore(scopeMeta.command, scopeKey, params),
    expectedAuthzIdentity: buildAuthzIdentityKeyCore(principal, scopeKey),
    expectedSchemaHash: meta.codec.schemaHash,
    resolveScopeMeta: (s) => syncDb.getScopeMeta(s),
  });
  const fieldsRegistry = createFieldsRegistry(scopeMeta.known_fields);
  const prevRecord = syncDb.getBaseline(scopeMeta.scope, tok.state);
  const snap = loadSnapshot();
  const currState = meta.codec.hashState(protocolVer, snap.items);
  const inWindow = resolveWindowVisible(meta, tok, targetKey, fieldsRegistry, snap.items);
  const visErr = tryAssertVisible(meta.policy, tok.viewSig, { targetKey, requiredFields, fieldsRegistry, inWindow });
  const targetVisible = snap.items.some((item) => String(item[entry.key_col] ?? "") === targetKey);
  if (currState.startsWith(tok.state) && visErr === null && targetVisible) {
    const viewFence = buildEmitViewFence(tok, scopeMeta, entry, params, snap.resultSha256);
    return { ok: true, scopeKey, scopeMeta, ...(viewFence !== undefined ? { viewFence } : {}) };
  }
  const { code, message } = resolveDivergenceCodeMessage({ visErr, targetVisible, tok, currentCas, targetKey, command: scopeMeta.command });
  return buildDivergenceResult({
    meta,
    tok,
    scopeMeta,
    entry,
    fieldsRegistry,
    prevRecord,
    currItems: snap.items,
    currState,
    currentCas,
    readEpoch: snap.readEpoch,
    activeBundleSha,
    syncDb,
    code,
    message,
  });
}
