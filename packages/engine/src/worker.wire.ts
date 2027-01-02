import {
  DiagCode,
  type Effect,
  FROZEN_LIMITS,
  IO_REQUEST_SPEC,
  type InstanceConfig,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  type ResolvedViewSpec,
  SecretLeakError,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  type VaultScanResponse,
  type ViewFenceSpec,
  assertEntityId,
  canonicalizeJcs,
  computeViewResultHashCore,
  createCapcliError,
  decodePrecondition,
  decodeStruct,
  decodeUtf8Lossy,
  errorMessageOfCore,
  failCore,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  objectValues,
  parseJcs,
  rethrowDomainOrError,
  utf8Bytes,
  vaultScanUnavailableError,
} from "@capcli/protocol";
import {
  type SpawnedProcess,
  type WorkerSpawnPlan,
  afterMs,
  fileExists,
  prepareWorkerSpawn,
  readCappedStream,
  readOptionalTextFile,
  sha256Hex,
  spawnProcess,
} from "@capcli/runtime";
import { buildFenceViewDefCore, requireResolvedSqlCore } from "./dispatch.core.js";
import type {
  ClaimedPrefetchRequest,
  ClaimedTurnContext,
  EngineExecDeps,
  EngineStore,
  VaultScanFn,
  WorkerMode,
  WorkerRunOptions,
} from "./engine.types.js";
import { resolveWorkerSandboxMode } from "./instance-config.wire.js";
import { readActiveRegistry } from "./instance.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-schema.core.js";
import { readInstanceConfig, readStoreConfig, writeStoreConfig } from "./store.wire.js";

const EFFECT_OPTS = { label: "effect", code: DiagCode.E_CONTRACT_VIOLATION, culprit: "cell" as const };

const EFFECT_DECODERS: Readonly<Record<string, (e: JcsObject) => Effect>> = {
  Mutate: (e) => {
    const obj = decodeStruct(
      e,
      {
        kind: { kind: "enum", values: ["Mutate"] as const },
        mode: { kind: "enum", values: ["set", "delete"] as const },
        next_state: { kind: "jcs", optional: true },
      },
      EFFECT_OPTS,
    );
    if (obj.mode === "delete") {
      if (Object.hasOwn(e, "next_state")) failCore(DiagCode.E_CONTRACT_VIOLATION, "Mutate delete must not carry next_state", "cell");
      return { kind: "Mutate", mode: "delete" };
    }
    if (!Object.hasOwn(e, "next_state")) failCore(DiagCode.E_CONTRACT_VIOLATION, "Mutate set missing next_state", "cell");
    return { kind: "Mutate", mode: "set", next_state: obj.next_state ?? null };
  },
  Send: (e) => {
    const obj = decodeStruct(
      e,
      {
        kind: { kind: "enum", values: ["Send"] as const },
        target: { kind: "string", non_empty: true },
        payload: { kind: "jcs" },
        deliver_at: { kind: "number", optional: true },
        reply_to: { kind: "string", optional: true },
        cancel_key: { kind: "string", optional: true },
        dedup_key: { kind: "string", optional: true },
        precondition: {
          kind: "custom",
          optional: true,
          decode: (value) => {
            if (!isJcsObject(value)) failCore(DiagCode.E_CONTRACT_VIOLATION, "Send precondition must be object", "cell");
            return decodePrecondition(value, "Send.precondition", { culprit: "cell" });
          },
        },
      },
      EFFECT_OPTS,
    );
    return {
      kind: "Send",
      target: obj.target,
      payload: obj.payload,
      ...(obj.deliver_at !== undefined ? { deliver_at: obj.deliver_at } : {}),
      ...(obj.reply_to !== undefined ? { reply_to: obj.reply_to } : {}),
      ...(obj.cancel_key !== undefined ? { cancel_key: obj.cancel_key } : {}),
      ...(obj.dedup_key !== undefined ? { dedup_key: obj.dedup_key } : {}),
      ...(obj.precondition !== undefined ? { precondition: obj.precondition } : {}),
    };
  },
  Cancel: (e) => {
    const obj = decodeStruct(
      e,
      {
        kind: { kind: "enum", values: ["Cancel"] as const },
        match_kind: { kind: "enum", values: ["cancel_key", "corr_id"] as const },
        match_value: { kind: "string", non_empty: true },
      },
      EFFECT_OPTS,
    );
    return { kind: "Cancel", match_kind: obj.match_kind, match_value: obj.match_value };
  },
  Io: (e) => {
    const obj = decodeStruct(
      e,
      {
        kind: { kind: "enum", values: ["Io"] as const },
        ...IO_REQUEST_SPEC,
      },
      EFFECT_OPTS,
    );
    return { kind: "Io", resource_id: obj.resource_id, op: obj.op, request: obj.request, reply_to: obj.reply_to };
  },
  Fail: (e) => {
    const obj = decodeStruct(
      e,
      {
        kind: { kind: "enum", values: ["Fail"] as const },
        terminal_reason: { kind: "string" },
      },
      EFFECT_OPTS,
    );
    return { kind: "Fail", terminal_reason: obj.terminal_reason };
  },
};

function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
  if (bytesLength > ceilingBytes) {
    failCore(DiagCode.E_EGRESS_OVERFLOW, `worker payload ${bytesLength} bytes exceeds ${ceilingBytes}`, "cell", {
      measured: bytesLength,
      ceiling: ceilingBytes,
    });
  }
}

function decodeTurnOutputCore(parsed: JcsValue): TurnOutputEnvelope {
  if (!isJcsObject(parsed) || !isArrayOf(parsed["effects"]) || !isArrayOf(parsed["logs"])) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "turn output must contain effects[] and logs[]", "cell");
  }
  if (!parsed["logs"].every((l): l is string => typeof l === "string"))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "turn logs must be string[]", "cell");
  const effects = parsed["effects"].map((item) => {
    if (!isJcsObject(item) || typeof item["kind"] !== "string")
      failCore(DiagCode.E_CONTRACT_VIOLATION, "effect must be object with kind", "cell");
    const decoder = EFFECT_DECODERS[item["kind"]];
    if (decoder === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `unknown effect kind ${item["kind"]}`, "cell");
    try {
      return decoder(item);
    } catch (err) {
      failCore(DiagCode.E_CONTRACT_VIOLATION, errorMessageOfCore(err), "cell");
    }
  });
  return { effects, logs: parsed["logs"] };
}

function decodeUpcastOutputCore(parsed: JcsValue): UpcastOutputEnvelope {
  if (!isJcsObject(parsed) || !Object.hasOwn(parsed, "value") || parsed["value"] === undefined) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "upcast output must contain value", "cell");
  }
  return { value: parsed["value"] };
}

const MAX_STDERR_BYTES = 8_192;

export function cellWorkerPath(bundleDir: string, cellId: string): string {
  return `${bundleDir}/cells/${assertEntityId(cellId, "cell id")}.js`;
}

const scanLeakError = (result: VaultScanResponse): SecretLeakError => {
  const kind = result.kind ?? "raw";
  return new SecretLeakError(result.confidence ?? "high", kind, "cell", `vault secret detected in payload (kind=${kind})`);
};

const assertScanClean = async (vault_scan: VaultScanFn | null | undefined, text: string): Promise<void> => {
  if (vault_scan === undefined || vault_scan === null) return;
  const result = await vault_scan(text);
  if (result.leaked) throw scanLeakError(result);
};

async function encodeTurnWorkerInput(
  input: TurnInputEnvelope,
  maxEgressBytes: number,
  vault_scan: VaultScanFn | null | undefined,
): Promise<string> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, maxEgressBytes);
  await assertScanClean(vault_scan, encoded);
  return encoded;
}

async function decodeTurnWorkerOutput(rawOut: string, vault_scan: VaultScanFn | null | undefined): Promise<TurnOutputEnvelope> {
  await assertScanClean(vault_scan, rawOut);
  return decodeTurnOutputCore(parseJcs(rawOut));
}

interface SpawnBunWorkerInput {
  readonly workerFile: string;
  readonly mode: WorkerMode;
  readonly stdinJson: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly plan: WorkerSpawnPlan;
  readonly redactStderr: (text: string) => Promise<{
    readonly text: string;
    readonly match: { readonly confidence: "high" | "low"; readonly kind: string } | null;
  }>;
}

async function spawnBunWorker(input: SpawnBunWorkerInput): Promise<string> {
  const { workerFile, mode, stdinJson, timeoutMs, maxEgressBytes, plan, redactStderr } = input;
  if (!fileExists(workerFile)) failCore(DiagCode.E_WORKER_CRASH, `missing worker ${workerFile}`, "engine");
  let proc: SpawnedProcess;
  try {
    proc = spawnProcess({
      cmd: [...plan.cmd],
      stdin: utf8Bytes(stdinJson),
      cwd: plan.cwd,
      env: { ...plan.env, CAPCLI_WORKER_MODE: mode },
    });
  } catch (err) {
    rethrowDomainOrError(
      err,
      createCapcliError({
        code: DiagCode.E_WORKER_CRASH,
        remedy: `worker spawn failed for ${workerFile}: ${errorMessageOfCore(err)}`,
        culprit: "engine",
      }),
    );
  }
  let timedOut = false;
  let stdoutOverflow = false;
  const timer = afterMs(timeoutMs, () => {
    timedOut = true;
    proc.kill(9);
  });
  try {
    const [out, err, code] = await Promise.all([
      readCappedStream(proc.stdout, maxEgressBytes, "worker stdout", () => {
        stdoutOverflow = true;
        proc.kill(9);
      }),
      readCappedStream(proc.stderr, MAX_STDERR_BYTES, "worker stderr"),
      proc.exited,
    ]);
    const stderrText = decodeUtf8Lossy(err).trim();
    const redacted = await redactStderr(stderrText);
    if (redacted.match !== null) {
      throw new SecretLeakError(
        redacted.match.confidence,
        redacted.match.kind,
        "cell",
        `vault secret detected in worker stderr (kind=${redacted.match.kind}): ${redacted.text.slice(0, 512)}`,
      );
    }
    if (timedOut)
      failCore(DiagCode.E_WORKER_TIMEOUT, `worker exceeded ${timeoutMs}ms`, "cell", { measured: timeoutMs, ceiling: timeoutMs });
    if (stdoutOverflow) {
      failCore(DiagCode.E_EGRESS_OVERFLOW, `worker stdout exceeded ${maxEgressBytes} bytes`, "cell", {
        measured: maxEgressBytes + 1,
        ceiling: maxEgressBytes,
      });
    }
    if (code !== 0) failCore(DiagCode.E_WORKER_CRASH, redacted.text || `worker exit ${code}`, "cell");
    return decodeUtf8Lossy(out).trim();
  } finally {
    timer.cancel();
  }
}

type PrepareWorkerSpawnFn = typeof prepareWorkerSpawn;

interface SpawnWorkerInput {
  readonly workerFile: string;
  readonly mode: WorkerMode;
  readonly encoded: string;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vault_scan?: VaultScanFn | null | undefined;
  readonly opts: WorkerRunOptions;
}

export async function spawnPreparedWorker(
  input: SpawnWorkerInput,
  prepareSpawn: PrepareWorkerSpawnFn = prepareWorkerSpawn,
): Promise<string> {
  const { workerFile, mode, encoded, timeoutMs, maxEgressBytes, vault_scan, opts } = input;
  const sandboxMode = resolveWorkerSandboxMode(opts.sandbox, opts.env);
  const plan = await prepareSpawn(workerFile, mode, timeoutMs, sandboxMode);
  try {
    return await spawnBunWorker({
      workerFile,
      mode,
      stdinJson: encoded,
      timeoutMs,
      maxEgressBytes,
      plan,
      redactStderr: async (text) => {
        if (vault_scan === undefined || vault_scan === null) return { text, match: null };
        const result = await vault_scan(text);
        return result.leaked
          ? {
              text: result.redacted ?? "[REDACTED]",
              match: { confidence: result.confidence ?? "high", kind: result.kind ?? "raw" },
            }
          : { text, match: null };
      },
    });
  } finally {
    plan.cleanup();
  }
}

interface ColdCellWorkerArgs {
  readonly workerFile: string;
  readonly input: TurnInputEnvelope;
  readonly timeoutMs: number;
  readonly maxEgressBytes: number;
  readonly vault_scan?: VaultScanFn | null | undefined;
  readonly opts?: WorkerRunOptions | undefined;
}

export const coldWorkerArgs = (
  prep: { readonly turn_ctx: ClaimedTurnContext; readonly worker_opts: WorkerRunOptions },
  workerFile: string,
  input: TurnInputEnvelope,
  timeoutMs: number,
  vault_scan: VaultScanFn | null | undefined,
): ColdCellWorkerArgs => ({
  workerFile,
  input,
  timeoutMs,
  maxEgressBytes: prep.turn_ctx.wire_bytes_ceiling,
  vault_scan,
  opts: prep.worker_opts,
});

export async function runColdCellWorker(args: ColdCellWorkerArgs): Promise<TurnOutputEnvelope> {
  const { workerFile, input, timeoutMs, maxEgressBytes, vault_scan, opts = {} } = args;
  const encoded = await encodeTurnWorkerInput(input, maxEgressBytes, vault_scan);
  const rawOut = await spawnPreparedWorker({ workerFile, mode: "turn", encoded, timeoutMs, maxEgressBytes, vault_scan, opts });
  return decodeTurnWorkerOutput(rawOut, vault_scan);
}

export async function runColdUpcastWorker(
  workerFile: string,
  input: UpcastInputEnvelope,
  timeoutMs: number,
  opts: WorkerRunOptions = {},
): Promise<UpcastOutputEnvelope> {
  const encoded = canonicalizeJcs(input);
  validateWorkerEgressCore(utf8Bytes(encoded).byteLength, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
  const rawOut = await spawnPreparedWorker({
    workerFile,
    mode: "upcast",
    encoded,
    timeoutMs,
    maxEgressBytes: FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES,
    opts,
  });
  return decodeUpcastOutputCore(parseJcs(rawOut));
}

interface UpcastFixtureInput {
  readonly workerFile: string;
  readonly fromVer: number;
  readonly toVer: number;
  readonly message: string;
  readonly state: JcsValue | null;
  readonly payload: JcsValue;
  readonly timeoutMs: number;
  readonly opts?: WorkerRunOptions | undefined;
}

export async function upcastFixtureInput(
  input: UpcastFixtureInput,
): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
  const { workerFile, fromVer, toVer, message, state, payload, timeoutMs } = input;
  const opts = input.opts ?? {};
  if (fromVer >= toVer) return { state, payload };
  const nextState =
    state !== null
      ? (await runColdUpcastWorker(workerFile, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs, opts)).value
      : null;
  const nextPayload = (
    await runColdUpcastWorker(workerFile, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs, opts)
  ).value;
  return { state: nextState, payload: nextPayload };
}

export interface ExecutionContext {
  readonly stateDir: string;
  readonly config: () => InstanceConfig;
  readonly registry: () => RegistryJson | null;
  readonly worker_opts: () => WorkerRunOptions;
  readonly deps: EngineExecDeps;
  readonly vaultScanRequired: () => boolean;
}

export function governanceSnapshotWorkerOpts(store: EngineStore): WorkerRunOptions {
  return loadExecutionContext(store, {
    mode: "governance_snapshot",
    mirror: null,
    vault_scan: null,
    sql_view_query: null,
    require_vault_scan: false,
  }).worker_opts();
}

export function loadExecutionContext(store: EngineStore, deps: EngineExecDeps): ExecutionContext {
  const stateDir = deriveStateDirFromDbPathCore(store.db_path);
  const loadConfig = (): InstanceConfig => {
    const cached = readStoreConfig(store);
    if (cached !== null) return cached;
    const loaded = readInstanceConfig(store);
    writeStoreConfig(store, loaded);
    return loaded;
  };
  return {
    stateDir,
    config: loadConfig,
    registry: () => readActiveRegistry(store),
    worker_opts: () => ({ sandbox: loadConfig().worker?.sandbox, env: loadConfig().env }),
    deps,
    vaultScanRequired: () =>
      deps.require_vault_scan ||
      objectValues(readActiveRegistry(store)?.resources ?? {}).some((resource) => resource.vault_refs.length > 0),
  };
}

const scanFault = (exec: ExecutionContext, err: unknown): VaultScanResponse => {
  if (exec.vaultScanRequired())
    throw new SecretLeakError(
      "high",
      "scan_unavailable",
      "engine",
      `vault secret scan failed (kind=scan_unavailable): ${errorMessageOfCore(err)}`,
    );
  return { leaked: false };
};

async function scanVaultText(exec: ExecutionContext, text: string): Promise<VaultScanResponse> {
  const scan = exec.deps.vault_scan;
  if (scan === null) {
    if (exec.vaultScanRequired()) throw vaultScanUnavailableError();
    return { leaked: false };
  }
  try {
    return await scan(text);
  } catch (err) {
    return scanFault(exec, err);
  }
}

export function assertVaultScanAvailable(exec: ExecutionContext): void {
  if (exec.deps.vault_scan === null && exec.vaultScanRequired()) throw vaultScanUnavailableError();
}

export async function assertVaultScanClean(exec: ExecutionContext, text: string): Promise<void> {
  const result = await scanVaultText(exec, text);
  if (result.leaked) throw scanLeakError(result);
}

export async function redactVaultText(exec: ExecutionContext, text: string): Promise<string> {
  const result = await scanVaultText(exec, text);
  if (!result.leaked) return text;
  return result.redacted ?? "[REDACTED]";
}

const sqlViewQueryOf = (deps: EngineExecDeps): NonNullable<EngineExecDeps["sql_view_query"]> => {
  if (deps.sql_view_query === null)
    failCore(
      DiagCode.E_IO_UPSTREAM,
      "sql-view-server handle not wired: kernel never runs view SQL itself; inject EngineExecDeps.sql_view_query",
      "engine",
      { retryable: true },
    );
  return deps.sql_view_query;
};

export async function executeTurnPrefetches(
  deps: EngineExecDeps,
  scope_key: string,
  prefetch_defs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Promise<Readonly<Record<string, TurnViewData>>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetch_defs) {
    const res = await sqlViewQueryOf(deps)({ def: req.def, scope_key: scope_key, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8Bytes(canonicalizeJcs(entry)).byteLength;
    if (totalBytes > maxPrefetchBytes) {
      failCore(DiagCode.E_PREFETCH_OVERFLOW, `prefetch exceeded ${maxPrefetchBytes} bytes`, "cell", {
        measured: totalBytes,
        ceiling: maxPrefetchBytes,
      });
    }
    out[req.slot] = entry;
  }
  return out;
}

export const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: RegistryJson | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(objectEntries(registry?.views ?? {}).map(([id, v]) => [id, v.secret_cols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of objectEntries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = {
      ...view,
      items: view.items.map((row) => fromEntries(objectEntries(row).filter(([k]) => !secretCols.has(k)))),
    };
  }
  return canonicalizeJcs(redacted);
};

export async function resolveFenceViewSha(
  deps: EngineExecDeps,
  bundleDir: string,
  view_fence: ViewFenceSpec,
  scope_key: string,
  registry: RegistryJson | null,
): Promise<string> {
  const viewId = view_fence.view_id;
  const sql = requireResolvedSqlCore(
    readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`) ?? null,
    `no sql resolvable for fence view ${viewId}`,
  );
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = view_fence.window;
  const envelope = await sqlViewQueryOf(deps)({
    def,
    scope_key: scope_key,
    params: view_fence.params,
    ...(win?.after_key !== undefined ? { after_key: win.after_key } : {}),
    ...(win?.cut_key !== undefined ? { cut_key: win.cut_key } : {}),
  });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatile_cols, sha256Hex);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: RegistryJson | null): ((viewId: string) => ResolvedViewSpec | null) =>
  (viewId: string) => {
    const sql = readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };
