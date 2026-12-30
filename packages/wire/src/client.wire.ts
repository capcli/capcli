import {
  type AdmissionEmitResult,
  type BundleSwapRequest,
  type BundleSwapResponse,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type HealthRequest,
  type IpcMethod,
  type IpcOutboxLease,
  type JcsObject,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type OutboxAuthorizeRequest,
  type OutboxAuthorizeResponse,
  type OutboxClaimRequest,
  type OutboxClaimResponse,
  type OutboxCompleteRequest,
  type OutboxCompleteResponse,
  QUERY_RESULT_SPEC,
  type QueryRouteRequest,
  type QueryRouteResult,
  type RepairRequest,
  type RepairResponse,
  type ServerHealth,
  type ServerRegisterRequest,
  type ServerRegisterResponse,
  TAINT_VALUES,
  type VaultCheckRequest,
  type VaultCheckResponse,
  type VaultRef,
  type VaultReloadRequest,
  type VaultReloadResponse,
  type VaultScanRequest,
  type VaultScanResponse,
  type VaultSecretSetRequest,
  type VaultSecretSetResponse,
  type WebhookAdmitRequest,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcResponseFrame,
  decodeSchemaMetaMapCore,
  decodeServerHealthCore,
  decodeStruct,
  encodeIpcFrame,
  findDiagnosticCode,
  isJcsObject,
  isVaultRef,
  stripUndefined,
  toJcsValue,
} from "@capcli/protocol";
import type { WireQuarantineSleep, WireServerHandle, WireTransport } from "@capcli/protocol";
import { encodeCursor, encodeQuarantineEntry, parseCursor } from "./cursor.core.js";
import { WireRpcError, handleWireFrame } from "./frame.wire.js";
import type { CursorState, QuarantineEntry, WireHandler } from "./wire.types.js";

const BUNDLE_SWAP_SPEC = {
  commit_seq: { kind: "int", min: 0 },
  from_sha: { kind: "string", non_empty: true, nullable: true },
  to_sha: { kind: "string", non_empty: true },
  direction: { kind: "enum", values: ["forward", "rollback"] },
  schema_hash: { kind: "string", non_empty: true },
} as const;

export interface WireClient extends WireQuarantineSleep<QuarantineEntry> {
  readonly logSnapshot: (req: LogSnapshotRequest) => Promise<LogSnapshotResponse>;
  readonly logTail: (req: LogTailRequest) => Promise<LogTailResponse>;
  readonly outboxClaim: (req: OutboxClaimRequest) => Promise<OutboxClaimResponse>;
  readonly outboxComplete: (req: OutboxCompleteRequest) => Promise<OutboxCompleteResponse>;
  readonly outboxAuthorize: (req: OutboxAuthorizeRequest) => Promise<OutboxAuthorizeResponse>;
  readonly bundleSwap: (req: BundleSwapRequest) => Promise<BundleSwapResponse>;
  readonly serverRegister: (req: ServerRegisterRequest) => Promise<ServerRegisterResponse>;
  readonly queryRoute: (req: QueryRouteRequest) => Promise<QueryRouteResult>;
  readonly health: (req?: HealthRequest) => Promise<ServerHealth>;
  readonly repair: (req: RepairRequest) => Promise<RepairResponse>;
  readonly vaultScan: (req: VaultScanRequest) => Promise<VaultScanResponse>;
  readonly vaultSecretSet: (req: VaultSecretSetRequest) => Promise<VaultSecretSetResponse>;
  readonly vaultReload: (req: VaultReloadRequest) => Promise<VaultReloadResponse>;
  readonly vaultCheck: (req: VaultCheckRequest) => Promise<VaultCheckResponse>;
  readonly webhookAdmit: (req: WebhookAdmitRequest) => Promise<AdmissionEmitResult>;
  readonly loadCursor: () => Promise<CursorState | null>;
  readonly saveCursorAtomic: (state: CursorState) => Promise<void>;
}

const UPSTREAM = { code: DiagCode.E_IO_UPSTREAM, culprit: "engine" } as const;

const trueOf = (value: unknown, label: string, fail: (message: string) => never): true =>
  value === true ? true : fail(`${label} must be true`);

const decodeVaultScan = (raw: JcsObject): VaultScanResponse => {
  const spec = decodeStruct(
    raw,
    {
      leaked: { kind: "boolean" },
      redacted: { kind: "string", optional: true },
      confidence: { kind: "enum", optional: true, values: ["high", "low"] },
      kind: { kind: "string", optional: true },
    },
    { label: "vault.scan result", ...UPSTREAM },
  );
  if (!spec.leaked) {
    if (spec.redacted !== undefined || spec.confidence !== undefined || spec.kind !== undefined)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "vault.scan leaked:false must not carry redacted/confidence/kind",
        culprit: "engine",
      });
    return { leaked: spec.leaked };
  }
  if (spec.redacted === undefined || spec.kind === undefined || spec.kind.length === 0)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "vault.scan leaked:true requires redacted and kind",
      culprit: "engine",
    });
  if (spec.confidence === undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "vault.scan leaked:true requires confidence high|low",
      culprit: "engine",
    });
  return { leaked: spec.leaked, redacted: spec.redacted, confidence: spec.confidence, kind: spec.kind };
};

const decodeRowEntry = (entry: unknown): ChangefeedRowEntry =>
  decodeStruct(
    entry,
    {
      kind: { kind: "enum", values: ["row"] },
      commit_seq: { kind: "int", min: 0 },
      seq: { kind: "int", min: 0 },
      state_epoch: { kind: "int", min: 0 },
      schema_ver: { kind: "int", min: 0 },
      cell_type: { kind: "string", non_empty: true },
      partition_key: { kind: "string" },
      scope_key: { kind: "string", non_empty: true },
      taint: { kind: "enum", values: TAINT_VALUES },
      deleted_at: { kind: "int", min: 0, nullable: true },
      ctx_ts: { kind: "int", min: 0 },
      post_state: { kind: "jcs" },
      meta: {
        kind: "custom",
        optional: true,
        decode: (value, _label, fail) => decodeSchemaMetaMapCore(value, "log entry meta", fail),
      },
    },
    { label: "log row entry", ...UPSTREAM },
  );

const decodeBundleChanged = (entry: unknown): ChangefeedEntry =>
  decodeStruct(
    entry,
    {
      kind: { kind: "enum", values: ["bundle_changed"] },
      ...BUNDLE_SWAP_SPEC,
    },
    { label: "log bundle_changed entry", ...UPSTREAM },
  );

const decodeChangefeedEntry = (entry: unknown): ChangefeedEntry => {
  if (isJcsObject(entry) && entry["kind"] === "bundle_changed") return decodeBundleChanged(entry);
  if (isJcsObject(entry) && entry["kind"] === "row") return decodeRowEntry(entry);
  throw createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `log entry kind must be row or bundle_changed, got ${JSON.stringify(isJcsObject(entry) ? (entry["kind"] ?? null) : null)}`,
    culprit: "engine",
  });
};

const decodeLease = (lease: unknown): IpcOutboxLease =>
  decodeStruct(
    lease,
    {
      io_id: { kind: "string", non_empty: true },
      signal_id: { kind: "string", non_empty: true },
      resource_id: { kind: "string", non_empty: true },
      op: { kind: "string", non_empty: true },
      scope_key: { kind: "string", non_empty: true },
      request: { kind: "jcs" },
      reply_to: { kind: "string", non_empty: true },
      idempotency_key: { kind: "string", non_empty: true },
      attempts: { kind: "int", min: 0 },
      leased_until: { kind: "int", min: 0 },
    },
    { label: "outbox lease", ...UPSTREAM },
  );

const vaultRefOf = (value: unknown, label: string, fail: (message: string) => never): VaultRef =>
  typeof value === "string" && isVaultRef(value) ? value : fail(`${label} must be a vault:// ref`);

export function createWireClient(transport: WireTransport): WireClient {
  let nextId = 0;
  const call = async (method: IpcMethod, params: Readonly<Record<string, unknown>>): Promise<JcsObject> => {
    nextId += 1;
    const id = String(nextId);
    const frame = encodeIpcFrame({
      id,
      method,
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      params: stripUndefined(params),
    });
    const raw = await transport.request(frame);
    const decoded = decodeIpcFrame(raw);
    if (decoded === null || decoded.rest.byteLength > 0)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "ipc transport returned a partial or multi-frame response",
        culprit: "engine",
      });
    const response = decodeIpcResponseFrame(decoded.value);
    if (response.id !== id)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `ipc response id ${response.id} does not match request id ${id}`,
        culprit: "engine",
      });
    if (!response.ok) throw new WireRpcError(response.error);
    const result = assertStrictJcs(response.result);
    if (!isJcsObject(result))
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `ipc ${method} result must be an object`, culprit: "engine" });
    return result;
  };
  return Object.freeze({
    logSnapshot: async (req: LogSnapshotRequest): Promise<LogSnapshotResponse> => {
      const raw = await call("log.snapshot", { ...req });
      const spec = decodeStruct(
        raw,
        {
          entries: { kind: "array", items: { kind: "custom", decode: (value) => decodeRowEntry(value) } },
          snapshot_commit_seq: { kind: "int", min: 0 },
          bundle_sha: { kind: "string", non_empty: true, nullable: true },
          has_more: { kind: "boolean", optional: true },
          next_cursor: { kind: "string", non_empty: true, optional: true, nullable: true },
        },
        { label: "log.snapshot result", ...UPSTREAM },
      );
      if ((spec.has_more === undefined) !== (spec.next_cursor === undefined))
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: "log.snapshot has_more and next_cursor must be supplied together",
          culprit: "engine",
        });
      return spec;
    },
    logTail: async (req: LogTailRequest): Promise<LogTailResponse> =>
      decodeStruct(
        await call("log.tail", { ...req }),
        {
          entries: { kind: "array", items: { kind: "custom", decode: (value) => decodeChangefeedEntry(value) } },
          high_water_commit_seq: { kind: "int", min: 0 },
        },
        { label: "log.tail result", ...UPSTREAM },
      ),
    outboxClaim: async (req: OutboxClaimRequest): Promise<OutboxClaimResponse> =>
      decodeStruct(
        await call("outbox.claim", { ...req }),
        { leases: { kind: "array", items: { kind: "custom", decode: (value) => decodeLease(value) } } },
        { label: "outbox.claim result", ...UPSTREAM },
      ),
    outboxComplete: async (req: OutboxCompleteRequest): Promise<OutboxCompleteResponse> =>
      decodeStruct(
        await call("outbox.complete", { ...req }),
        { settled: { kind: "boolean" } },
        { label: "outbox.complete result", ...UPSTREAM },
      ),
    outboxAuthorize: async (req: OutboxAuthorizeRequest): Promise<OutboxAuthorizeResponse> => {
      const spec = decodeStruct(
        await call("outbox.authorize", { ...req }),
        {
          authorized: { kind: "boolean" },
          error_code: { kind: "string", optional: true, non_empty: true },
        },
        { label: "outbox.authorize result", ...UPSTREAM },
      );
      const diagnosticCode = spec.error_code === undefined ? undefined : findDiagnosticCode(spec.error_code);
      if (spec.error_code !== undefined && diagnosticCode === undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `ipc outbox.authorize error_code ${spec.error_code} is not a diagnostic code`,
          culprit: "engine",
        });
      if (spec.authorized && diagnosticCode !== undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: "ipc outbox.authorize authorized:true must not carry error_code",
          culprit: "engine",
        });
      if (!spec.authorized && diagnosticCode === undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: "ipc outbox.authorize authorized:false requires error_code",
          culprit: "engine",
        });
      return { authorized: spec.authorized, ...(diagnosticCode !== undefined ? { error_code: diagnosticCode } : {}) };
    },
    bundleSwap: async (req: BundleSwapRequest): Promise<BundleSwapResponse> =>
      decodeStruct(await call("bundle.swap", { ...req }), BUNDLE_SWAP_SPEC, { label: "bundle.swap result", ...UPSTREAM }),
    serverRegister: async (req: ServerRegisterRequest): Promise<ServerRegisterResponse> => {
      const spec = decodeStruct(
        await call("server.register", { ...req }),
        { registered: { kind: "custom", decode: trueOf }, commit_seq: { kind: "int", min: 0 } },
        { label: "server.register result", ...UPSTREAM },
      );
      return { registered: spec.registered, commit_seq: spec.commit_seq };
    },
    queryRoute: async (req: QueryRouteRequest): Promise<QueryRouteResult> =>
      decodeStruct(await call("query.route", { ...req }), QUERY_RESULT_SPEC, { label: "query.route result", ...UPSTREAM }),
    health: async (req: HealthRequest = {}): Promise<ServerHealth> => decodeServerHealthCore(await call("health", { ...req })),
    repair: async (req: RepairRequest): Promise<RepairResponse> =>
      decodeStruct(
        await call("repair", { ...req }),
        {
          rebuilt: { kind: "boolean" },
          high_water_commit_seq: { kind: "int", min: 0 },
          quarantined_count: { kind: "int", min: 0 },
        },
        { label: "repair result", ...UPSTREAM },
      ),
    vaultScan: async (req: VaultScanRequest): Promise<VaultScanResponse> => decodeVaultScan(await call("vault.scan", { ...req })),
    vaultSecretSet: async (req: VaultSecretSetRequest): Promise<VaultSecretSetResponse> => {
      const spec = decodeStruct(
        await call("vault.secret_set", { ...req }),
        {
          vault_ref: { kind: "custom", decode: vaultRefOf },
          set: { kind: "custom", decode: trueOf },
          vault_backend: { kind: "enum", values: ["plaintext", "aes256gcm"] },
          source: { kind: "enum", values: ["vault_file"] },
        },
        { label: "vault.secret_set result", ...UPSTREAM },
      );
      if (spec.vault_ref !== req.vault_ref)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.secret_set vault_ref ${spec.vault_ref} does not match request ${req.vault_ref}`,
          culprit: "engine",
        });
      return { vault_ref: spec.vault_ref, set: spec.set, vault_backend: spec.vault_backend, source: spec.source };
    },
    vaultReload: async (req: VaultReloadRequest): Promise<VaultReloadResponse> =>
      decodeStruct(
        await call("vault.reload", { ...req }),
        {
          reloaded_count: { kind: "int", min: 0 },
          vault_backend: { kind: "enum", values: ["plaintext", "aes256gcm"] },
          env_sourced_refs: { kind: "array", items: { kind: "string" } },
        },
        { label: "vault.reload result", ...UPSTREAM },
      ),
    vaultCheck: async (req: VaultCheckRequest): Promise<VaultCheckResponse> => {
      const spec = decodeStruct(
        await call("vault.check", { ...req }),
        { ok: { kind: "custom", decode: trueOf }, checked_count: { kind: "int", min: 0 } },
        { label: "vault.check result", ...UPSTREAM },
      );
      if (spec.checked_count !== req.vault_refs.length)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `vault.check checked_count ${spec.checked_count} does not match ${req.vault_refs.length} requested refs`,
          culprit: "engine",
        });
      return { ok: spec.ok, checked_count: spec.checked_count };
    },
    webhookAdmit: async (req: WebhookAdmitRequest): Promise<AdmissionEmitResult> =>
      decodeStruct(
        await call("webhook.admit", { ...req, payload: toJcsValue(req.payload) }),
        {
          signal_id: { kind: "string", non_empty: true },
          corr_id: { kind: "string", non_empty: true },
          state_modified: { kind: "boolean" },
          deduplicated: { kind: "boolean" },
        },
        { label: "webhook.admit result", ...UPSTREAM },
      ),
    loadCursor: async (): Promise<CursorState | null> => parseCursor(await transport.loadCursor()),
    saveCursorAtomic: (state: CursorState): Promise<void> => transport.saveCursorAtomic(encodeCursor(state)),
    appendQuarantine: (entry: QuarantineEntry): Promise<void> => transport.appendQuarantine(encodeQuarantineEntry(entry)),
    countQuarantine: (): Promise<number> => transport.countQuarantine(),
    sleep: (ms: number): Promise<void> => transport.sleep(ms),
  });
}

export function createWireServer(transport: WireTransport, handler: WireHandler): Promise<WireServerHandle> {
  return transport.serve((frame) =>
    handleWireFrame(frame, handler, {
      ...(transport.token !== undefined ? { token: transport.token } : {}),
      ...(transport.compareToken !== undefined ? { compareToken: transport.compareToken } : {}),
    }),
  );
}
