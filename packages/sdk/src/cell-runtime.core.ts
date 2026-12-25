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
  type JcsObject,
  type JcsValue,
  TAINT_VALUES,
  type Taint,
  type TurnContextWire,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type TurnViewData,
  type ViewFenceSpec,
  assertStrictJcs,
  decodePrecondition,
  decodeViewFenceWindow,
  deriveTurnUuid,
  fromEntries,
  hmacSha256HexPure,
  isArrayOf,
  isJcsObject,
  objectEntries,
  parseSignalTarget,
  pickOneOf,
  reqNum,
  reqStr,
} from "@capcli/protocol";
import { flattenEffects } from "./effects.core.js";
import { assertNonEmptyCore, assertSafeEntityIdCore, fail } from "./fail.core.js";

/**
 * A stored turn handler. The builder's typed surface already checked the
 * precise payload/state signature; storage erases to the default handler
 * args and the return value is narrowed from `unknown` by flattenEffects.
 */
export type TurnHandlerFn = (args: CellTurnHandlerArgs<CellMode, JcsValue, JcsValue, Readonly<Record<string, CellViewSlot>>>) => unknown;

interface TurnRuntimeSink {
  readonly nextSeq: () => number;
  readonly log: (message: string) => void;
  readonly readLogs: () => readonly string[];
}

/** Turn-scoped log/sequence accumulator; the one mutable cell in a turn. */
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

const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && pickOneOf(TAINT_VALUES, v) !== undefined;

export const reqObj = (v: JcsValue | undefined, label: string): JcsObject => (isJcsObject(v) ? v : fail(`${label} must be plain object`));

export const reqArrObj = (v: JcsValue | undefined, label: string): readonly JcsObject[] =>
  isArrayOf(v) ? v.map((item) => reqObj(item, `${label}[]`)) : fail(`${label} must be array`);

const parseTurnContext = (raw: JcsValue | undefined): TurnContextWire => {
  const c = reqObj(raw, "ctx");
  const taint = c["taint"];
  if (!isTaint(taint)) return fail("ctx.taint must be clean or untrusted");
  return {
    ts: reqNum(c, "ts"),
    scope_key: reqStr(c, "scope_key"),
    taint,
    corr_id: reqStr(c, "corr_id"),
    epoch: reqNum(c, "epoch"),
    partition_key: reqStr(c, "partition_key"),
    permit_id: reqStr(c, "permit_id"),
    signal_id: reqStr(c, "signal_id"),
  };
};

const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
  const obj = reqObj(raw, "turn input");
  if (obj["state"] === undefined || obj["payload"] === undefined) return fail("turn input missing state or payload");
  const prefetched_views = fromEntries(
    objectEntries(reqObj(obj["prefetched_views"], "prefetched_views")).map(([slot, v]): readonly [string, TurnViewData] => {
      const entry = reqObj(v, `prefetched_views.${slot}`);
      const window = entry["window"] !== undefined ? decodeViewFenceWindow(entry["window"], `prefetched_views.${slot}.window`) : undefined;
      return [
        slot,
        {
          items: reqArrObj(entry["items"], `prefetched_views.${slot}.items`),
          result_sha256: reqStr(entry, "result_sha256"),
          view_id: reqStr(entry, "view_id"),
          params: reqObj(entry["params"], `${slot}.params`),
          ...(window !== undefined ? { window } : {}),
        },
      ];
    }),
  );
  return {
    state: obj["state"] ?? null,
    message: reqStr(obj, "message"),
    payload: obj["payload"] ?? null,
    prefetched_views,
    ctx: parseTurnContext(obj["ctx"]),
  };
};

export const buildHandle =
  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, TurnHandlerFn>) =>
  (input: TurnInputEnvelope): TurnOutputEnvelope => {
    const fn = dispatchMap.get(input.message);
    if (fn === undefined) return fail(`unknown message ${input.message} on ${manifest.id}`);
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
        if (parsed.kind !== "cell" || parsed.partitionKey !== undefined) return fail(`invalid partitionKey override for ${target}`);
        resolved = `${parsed.cellId}:${assertNonEmptyCore(opts.partitionKey, "send partitionKey")}.${parsed.msgName}`;
      }
      parseSignalTarget(resolved);
      if (opts?.deliverAt !== undefined && !Number.isFinite(opts.deliverAt)) return fail("deliverAt must be finite");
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
    // Cell payload defaults are `unknown` in protocol: every payload/state/
    // request crossing into an effect is narrowed by assertStrictJcs here,
    // the single runtime boundary, never by a reflection helper.
    const ctx: CellContext = Object.freeze({
      ts: input.ctx.ts,
      scopeKey: input.ctx.scope_key,
      taint: input.ctx.taint,
      corrId: input.ctx.corr_id,
      epoch: input.ctx.epoch,
      partitionKey: input.ctx.partition_key,
      // Real HMAC-SHA256 (keyed by permit id), never the plain 1-arg hash:
      // a HashFn is silently assignable to HmacFn, so name the HMAC explicitly.
      uuid: () => deriveTurnUuid(input.ctx.permit_id, input.ctx.signal_id, sink.nextSeq(), hmacSha256HexPure),
      log: (message: string) => sink.log(String(message)),
      self: <TMsg extends string>(msg: TMsg): `${string}.${TMsg}` => `${manifest.id}.${msg}`,
      mutate: (nextState: unknown) =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot mutate")
          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcs(nextState) }),
      delete: () =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot delete")
          : Object.freeze({ kind: "Mutate", mode: "delete" }),
      send: makeSend,
      cancel: (cancelKey: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "cancel_key", match_value: assertNonEmptyCore(cancelKey, "cancelKey") }),
      cancelSelfCorr: (corrId?: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "corr_id", match_value: assertNonEmptyCore(corrId ?? input.ctx.corr_id, "corrId") }),
      io: (resourceId: string, op: string, request: unknown, replyTo: string) =>
        Object.freeze({
          kind: "Io",
          resource_id: assertSafeEntityIdCore(resourceId, "io resourceId"),
          op: assertSafeEntityIdCore(op, "io op"),
          request: assertStrictJcs(request),
          reply_to: routeSelf(replyTo),
        }),
      fail: (reason: string) => Object.freeze({ kind: "Fail", terminal_reason: assertNonEmptyCore(reason, "fail reason") }),
      awaitTimeout: (slot: string, delayMs: number, onTimeout: string, payload: unknown) =>
        Number.isFinite(delayMs) && delayMs >= 0
          ? Object.freeze([
              ctx.cancel(slot),
              makeSend(routeSelf(onTimeout), payload, { deliverAt: input.ctx.ts + delayMs, cancelKey: slot }),
            ])
          : fail("timeout delayMs must be >= 0"),
      awaitIo: (resourceId: string, op: string, request: unknown, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
        Object.freeze([
          ctx.io(resourceId, op, request, opts.replyTo),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload)
            : []),
        ]),
      awaitSend: (target: string, payload: unknown, opts: CellAwaitSendOptions<`${string}.${string}`>) =>
        Object.freeze([
          makeSend(target, payload, opts),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload)
            : []),
        ]),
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
  return isArrayOf(out.effects) && isArrayOf(out.logs) ? out : fail("corrupt TurnOutputEnvelope");
}
