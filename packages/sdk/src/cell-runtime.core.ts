import {
  type BuiltCellModule,
  type CellAwaitIoOptions,
  type CellAwaitSendOptions,
  type CellContext,
  type CellManifest,
  type CellMode,
  type CellSendOptions,
  type CellTurnHandlerArgs,
  type CellViewSlot,
  DiagCode,
  type Effect,
  type JcsValue,
  type SchemaDef,
  TAINT_VALUES,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type UpcastInputEnvelope,
  type UpcastOutputEnvelope,
  type UpcastStepFn,
  type ViewFenceSpec,
  assertStrictJcs,
  contractFail,
  createCapcliError,
  decodePrecondition,
  decodeStruct,
  decodeViewFenceWindow,
  deriveTurnUuid,
  fromEntries,
  hmacSha256HexPure,
  isArrayOf,
  objectEntries,
  parseSignalTarget,
} from "@capcli/protocol";
import { assertNonEmptyCore, assertPosIntCore, assertSafeEntityIdCore, checkedSchemaValue, flattenEffects, isFn } from "./builder.core.js";
import type { MessageUpcastStep } from "./builder.types.js";
import { isSchemaNodeCarrier } from "./schema.core.js";

export type TurnHandlerFn = (args: CellTurnHandlerArgs<CellMode, JcsValue, JcsValue, Readonly<Record<string, CellViewSlot>>>) => unknown;

interface TurnRuntimeSink {
  readonly nextSeq: () => number;
  readonly log: (message: string) => void;
  readonly readLogs: () => readonly string[];
}

const createTurnSink = (): TurnRuntimeSink => {
  let logs: readonly string[] = [];
  let seq = 0;
  return {
    nextSeq: (): number => {
      seq += 1;
      return seq - 1;
    },
    log: (message: string): void => {
      logs = [...logs, message];
    },
    readLogs: (): readonly string[] => Object.freeze([...logs]),
  };
};

const parseTurnInput = (raw: JcsValue): TurnInputEnvelope =>
  decodeStruct(
    raw,
    {
      state: { kind: "jcs" },
      message: { kind: "string" },
      payload: { kind: "jcs" },
      prefetched_views: {
        kind: "record",
        values: {
          kind: "custom",
          decode: (value, label): TurnViewData =>
            decodeStruct(
              value,
              {
                items: { kind: "array", items: { kind: "object" } },
                result_sha256: { kind: "string" },
                view_id: { kind: "string" },
                params: { kind: "object" },
                window: {
                  kind: "custom",
                  optional: true,
                  decode: (window, windowLabel) => decodeViewFenceWindow(window, windowLabel),
                },
              },
              { label },
            ),
        },
      },
      ctx: {
        kind: "struct",
        fields: {
          ts: { kind: "number" },
          scope_key: { kind: "string" },
          taint: { kind: "enum", values: TAINT_VALUES },
          corr_id: { kind: "string" },
          epoch: { kind: "number" },
          partition_key: { kind: "string" },
          permit_id: { kind: "string" },
          signal_id: { kind: "string" },
        },
      },
    },
    { label: "turn input" },
  );

export const buildHandle =
  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, TurnHandlerFn>) =>
  (input: TurnInputEnvelope): TurnOutputEnvelope => {
    const fn = dispatchMap.get(input.message);
    if (fn === undefined) return contractFail(`unknown message ${input.message} on ${manifest.id}`);
    const sink = createTurnSink();
    const routeSelf = (target: string): string => {
      if (manifest.concurrency.mode !== "partitioned" || input.ctx.partition_key.length === 0) return target;
      const parsed = parseSignalTarget(target);
      return parsed.kind === "cell" && parsed.cell_id === manifest.id && parsed.partition_key === undefined
        ? `${parsed.cell_id}:${input.ctx.partition_key}.${parsed.msg_name}`
        : target;
    };
    const makeSend = (target: string, payload: unknown, opts?: CellSendOptions): Effect => {
      let resolved = target;
      if (opts?.partition_key !== undefined) {
        const parsed = parseSignalTarget(target);
        if (parsed.kind !== "cell" || parsed.partition_key !== undefined)
          return contractFail(`invalid partition_key override for ${target}`);
        resolved = `${parsed.cell_id}:${assertNonEmptyCore(opts.partition_key, "send partition_key")}.${parsed.msg_name}`;
      }
      parseSignalTarget(resolved);
      if (opts?.deliver_at !== undefined && !Number.isFinite(opts.deliver_at)) return contractFail("deliver_at must be finite");
      return Object.freeze({
        kind: "Send",
        target: resolved,
        payload: assertStrictJcs(payload),
        ...(opts?.deliver_at !== undefined ? { deliver_at: opts.deliver_at } : {}),
        ...(opts?.reply_to !== undefined ? { reply_to: routeSelf(opts.reply_to) } : {}),
        ...(opts?.cancel_key !== undefined ? { cancel_key: assertNonEmptyCore(opts.cancel_key, "cancel_key") } : {}),
        ...(opts?.dedup_key !== undefined ? { dedup_key: assertNonEmptyCore(opts.dedup_key, "dedup_key") } : {}),
        ...(opts?.precondition !== undefined
          ? { precondition: decodePrecondition(assertStrictJcs(opts.precondition), "precondition", { require_sha64: false }) }
          : {}),
      });
    };
    const makeCancel = (match_kind: "cancel_key" | "corr_id", match_value: string): Effect =>
      Object.freeze({
        kind: "Cancel",
        match_kind: match_kind,
        match_value: assertNonEmptyCore(match_value, match_kind === "cancel_key" ? "cancel_key" : "corr_id"),
      });
    const makeAwaitTimeout = (slot: string, delay_ms: number, on_timeout: string, payload: unknown): readonly Effect[] =>
      Number.isFinite(delay_ms) && delay_ms >= 0
        ? Object.freeze([
            makeCancel("cancel_key", slot),
            makeSend(routeSelf(on_timeout), payload, { deliver_at: input.ctx.ts + delay_ms, cancel_key: slot }),
          ])
        : contractFail("timeout delay_ms must be >= 0");
    const withTimeout = (
      first: Effect,
      opts: CellAwaitIoOptions<`${string}.${string}`> | CellAwaitSendOptions<`${string}.${string}`>,
    ): readonly Effect[] =>
      Object.freeze([
        first,
        ...(opts.timeout_slot !== undefined
          ? makeAwaitTimeout(opts.timeout_slot, opts.timeout_ms, opts.on_timeout, opts.timeout_payload)
          : []),
      ]);
    const ctx: CellContext = Object.freeze({
      ts: input.ctx.ts,
      scope_key: input.ctx.scope_key,
      taint: input.ctx.taint,
      corr_id: input.ctx.corr_id,
      epoch: input.ctx.epoch,
      partition_key: input.ctx.partition_key,
      uuid: () => deriveTurnUuid(input.ctx.permit_id, input.ctx.signal_id, sink.nextSeq(), hmacSha256HexPure),
      log: (message: string) => sink.log(String(message)),
      self: <TMsg extends string>(msg: TMsg): `${string}.${TMsg}` => `${manifest.id}.${msg}`,
      mutate: (nextState: unknown) =>
        manifest.concurrency.mode === "stateless"
          ? contractFail("stateless cell cannot mutate")
          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcs(nextState) }),
      delete: () =>
        manifest.concurrency.mode === "stateless"
          ? contractFail("stateless cell cannot delete")
          : Object.freeze({ kind: "Mutate", mode: "delete" }),
      send: makeSend,
      cancel: (cancel_key: string) => makeCancel("cancel_key", cancel_key),
      cancelSelfCorr: (corr_id?: string) => makeCancel("corr_id", corr_id ?? input.ctx.corr_id),
      io: (resource_id: string, op: string, request: unknown, reply_to: string) =>
        Object.freeze({
          kind: "Io",
          resource_id: assertSafeEntityIdCore(resource_id, "io resource_id"),
          op: assertSafeEntityIdCore(op, "io op"),
          request: assertStrictJcs(request),
          reply_to: routeSelf(reply_to),
        }),
      fail: (reason: string) => Object.freeze({ kind: "Fail", terminal_reason: assertNonEmptyCore(reason, "fail reason") }),
      awaitTimeout: makeAwaitTimeout,
      awaitIo: (resource_id: string, op: string, request: unknown, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
        withTimeout(ctx.io(resource_id, op, request, opts.reply_to), opts),
      awaitSend: (target: string, payload: unknown, opts: CellAwaitSendOptions<`${string}.${string}`>) =>
        withTimeout(makeSend(target, payload, opts), opts),
    });
    const views = Object.freeze(
      fromEntries(
        objectEntries(input.prefetched_views).map(([slot, data]): readonly [string, CellViewSlot] => [
          slot,
          Object.freeze({
            items: Object.freeze(data.items),
            one: () => data.items[0],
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
    const effects = flattenEffects(fn(Object.freeze({ state: input.state, payload: input.payload, views, ctx })));
    return Object.freeze({ effects, logs: sink.readLogs() });
  };

export function executeWorkerTurnCore(cell_module: BuiltCellModule, input: JcsValue): TurnOutputEnvelope {
  const out = cell_module.handle(parseTurnInput(input));
  return isArrayOf(out.effects) && isArrayOf(out.logs) ? out : contractFail("corrupt TurnOutputEnvelope");
}

export interface UpcastStep {
  readonly from_ver: number;
  readonly upcast: UpcastStepFn;
}

export const finalizeSteps = (steps: readonly UpcastStep[], label: string): readonly UpcastStep[] => {
  const seen = new Set<number>();
  for (const step of steps) {
    if (seen.has(step.from_ver)) return contractFail(`duplicate ${label} upcast from_ver ${step.from_ver}`);
    seen.add(step.from_ver);
  }
  return Object.freeze([...steps].sort((a, b) => a.from_ver - b.from_ver));
};

export const runUpcastChain = (steps: readonly UpcastStep[], schema_ver: number, from_ver: number, value: JcsValue): JcsValue => {
  if (!Number.isInteger(from_ver) || from_ver < 1 || from_ver > schema_ver)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `invalid upcast from_ver ${from_ver} for schema_ver ${schema_ver}`,
      culprit: "caller",
      measured: from_ver,
      ceiling: schema_ver,
    });
  return steps.reduce((curr, step) => (step.from_ver >= from_ver ? step.upcast(curr) : curr), assertStrictJcs(value));
};

export const makeUpcastFrom =
  (
    prevSteps: readonly UpcastStep[] = [],
  ): (<TOld>(from_ver: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue) => MessageUpcastStep) =>
  <TOld>(from_ver: number, schema: SchemaDef<TOld>, fn: (old: TOld) => JcsValue): MessageUpcastStep => {
    assertPosIntCore(from_ver, "upcast from_ver");
    if (!isSchemaNodeCarrier(schema) || !isFn(fn)) return contractFail("upcast requires SchemaDef and function");
    const upcast: UpcastStepFn = (value) => assertStrictJcs(fn(checkedSchemaValue(schema, value, "upcast input")));
    const steps = Object.freeze([...prevSteps, { from_ver: from_ver, upcast }]);
    return Object.freeze({ from_ver: from_ver, schema: { node: schema.node }, upcast, steps, from: makeUpcastFrom(steps) });
  };

const parseUpcastInput = (raw: JcsValue): UpcastInputEnvelope => {
  const input = decodeStruct(
    raw,
    {
      kind: { kind: "enum", values: ["state", "signal"] },
      from_ver: { kind: "int", min: 1 },
      to_ver: { kind: "int", min: 1 },
      message: { kind: "string", optional: true },
      value: { kind: "jcs" },
    },
    { label: "upcast input" },
  );
  if (input.to_ver < input.from_ver) return contractFail("upcast to_ver < from_ver");
  if (input.kind === "signal" && (input.message === undefined || input.message.length === 0))
    return contractFail("signal upcast requires message");
  return input;
};

export function executeWorkerUpcastCore(cell_module: BuiltCellModule, raw: JcsValue): UpcastOutputEnvelope {
  const input = parseUpcastInput(raw);
  if (input.to_ver !== cell_module.manifest.schema_ver)
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `upcast to_ver ${input.to_ver} != schema_ver ${cell_module.manifest.schema_ver}`,
      culprit: "caller",
      measured: input.to_ver,
      ceiling: cell_module.manifest.schema_ver,
    });
  if (input.from_ver === input.to_ver) return { value: assertStrictJcs(input.value) };
  if (input.kind === "state")
    return { value: assertStrictJcs(cell_module.upcastState ? cell_module.upcastState(input.from_ver, input.value) : input.value) };
  return {
    value: assertStrictJcs(
      cell_module.upcastSignal ? cell_module.upcastSignal(input.message ?? "", input.from_ver, input.value) : input.value,
    ),
  };
}
