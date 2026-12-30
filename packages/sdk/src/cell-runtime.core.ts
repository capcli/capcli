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
  type Effect,
  type JcsValue,
  TAINT_VALUES,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewFenceSpec,
  assertStrictJcs,
  contractFail,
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
import { flattenEffects } from "./effects.core.js";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./fail.core.js";

export type TurnHandlerFn = (args: CellTurnHandlerArgs<CellMode, JcsValue, JcsValue, Readonly<Record<string, CellViewSlot>>>) => unknown;

interface TurnRuntimeSink {
  readonly nextSeq: () => number;
  readonly log: (message: string) => void;
  readonly readLogs: () => readonly string[];
}

class TurnSink implements TurnRuntimeSink {
  private logs: readonly string[] = [];
  private seq = 0;

  nextSeq(): number {
    const current = this.seq;
    this.seq += 1;
    return current;
  }

  log(message: string): void {
    this.logs = [...this.logs, message];
  }

  readLogs(): readonly string[] {
    return Object.freeze([...this.logs]);
  }
}

const createTurnSink = (): TurnRuntimeSink => new TurnSink();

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
      return parsed.kind === "cell" && parsed.cellId === manifest.id && parsed.partitionKey === undefined
        ? `${parsed.cellId}:${input.ctx.partition_key}.${parsed.msgName}`
        : target;
    };
    const makeSend = (target: string, payload: unknown, opts?: CellSendOptions): Effect => {
      let resolved = target;
      if (opts?.partitionKey !== undefined) {
        const parsed = parseSignalTarget(target);
        if (parsed.kind !== "cell" || parsed.partitionKey !== undefined) return contractFail(`invalid partitionKey override for ${target}`);
        resolved = `${parsed.cellId}:${assertNonEmptyCore(opts.partitionKey, "send partitionKey")}.${parsed.msgName}`;
      }
      parseSignalTarget(resolved);
      if (opts?.deliverAt !== undefined && !Number.isFinite(opts.deliverAt)) return contractFail("deliverAt must be finite");
      return Object.freeze({
        kind: "Send",
        target: resolved,
        payload: assertStrictJcs(payload),
        ...(opts?.deliverAt !== undefined ? { deliver_at: opts.deliverAt } : {}),
        ...(opts?.replyTo !== undefined ? { reply_to: routeSelf(opts.replyTo) } : {}),
        ...(opts?.cancelKey !== undefined ? { cancel_key: assertNonEmptyCore(opts.cancelKey, "cancelKey") } : {}),
        ...(opts?.dedupKey !== undefined ? { dedup_key: assertNonEmptyCore(opts.dedupKey, "dedupKey") } : {}),
        ...(opts?.precondition !== undefined
          ? { precondition: decodePrecondition(assertStrictJcs(opts.precondition), "precondition", { requireSha64: false }) }
          : {}),
      });
    };
    const makeCancel = (matchKind: "cancel_key" | "corr_id", matchValue: string): Effect =>
      Object.freeze({
        kind: "Cancel",
        match_kind: matchKind,
        match_value: assertNonEmptyCore(matchValue, matchKind === "cancel_key" ? "cancelKey" : "corrId"),
      });
    const makeAwaitTimeout = (slot: string, delayMs: number, onTimeout: string, payload: unknown): readonly Effect[] =>
      Number.isFinite(delayMs) && delayMs >= 0
        ? Object.freeze([
            makeCancel("cancel_key", slot),
            makeSend(routeSelf(onTimeout), payload, { deliverAt: input.ctx.ts + delayMs, cancelKey: slot }),
          ])
        : contractFail("timeout delayMs must be >= 0");
    const withTimeout = (
      first: Effect,
      opts: CellAwaitIoOptions<`${string}.${string}`> | CellAwaitSendOptions<`${string}.${string}`>,
    ): readonly Effect[] =>
      Object.freeze([
        first,
        ...(opts.timeoutSlot !== undefined ? makeAwaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload) : []),
      ]);
    const ctx: CellContext = Object.freeze({
      ts: input.ctx.ts,
      scopeKey: input.ctx.scope_key,
      taint: input.ctx.taint,
      corrId: input.ctx.corr_id,
      epoch: input.ctx.epoch,
      partitionKey: input.ctx.partition_key,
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
      cancel: (cancelKey: string) => makeCancel("cancel_key", cancelKey),
      cancelSelfCorr: (corrId?: string) => makeCancel("corr_id", corrId ?? input.ctx.corr_id),
      io: (resourceId: string, op: string, request: unknown, replyTo: string) =>
        Object.freeze({
          kind: "Io",
          resource_id: assertSafeEntityIdCore(resourceId, "io resourceId"),
          op: assertSafeEntityIdCore(op, "io op"),
          request: assertStrictJcs(request),
          reply_to: routeSelf(replyTo),
        }),
      fail: (reason: string) => Object.freeze({ kind: "Fail", terminal_reason: assertNonEmptyCore(reason, "fail reason") }),
      awaitTimeout: makeAwaitTimeout,
      awaitIo: (resourceId: string, op: string, request: unknown, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
        withTimeout(ctx.io(resourceId, op, request, opts.replyTo), opts),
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

export function executeWorkerTurnCore(cellModule: BuiltCellModule, input: JcsValue): TurnOutputEnvelope {
  const out = cellModule.handle(parseTurnInput(input));
  return isArrayOf(out.effects) && isArrayOf(out.logs) ? out : contractFail("corrupt TurnOutputEnvelope");
}
