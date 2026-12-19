import {
  type BuiltCellModule,
  type CellAwaitIoOptions,
  type CellAwaitSendOptions,
  type CellContext,
  type CellManifest,
  type CellSendOptions,
  type CellViewSlot,
  type Effect,
  type JcsObject,
  type JcsValue,
  type Taint,
  type TurnContextWire,
  type TurnInputEnvelope,
  type TurnOutputEnvelope,
  type ViewFenceSpec,
  type ViewFenceWindow,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import type { SignalPrecondition } from "@capcli/protocol";
import type { TurnViewData } from "@capcli/protocol";
import { flattenEffects } from "./effects.core.js";
import { deriveTurnUuidCore } from "./hmac.core.js";
import { assertStrictJcsCore, isJcsObjectValueCore } from "./jcs.core.js";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./schema.core.js";

export type HandlerFnT = (input: never) => unknown;

type HandlerFn = HandlerFnT;

export const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};

export const once = <T>(curr: T | undefined, label: string, next: T): T =>
  curr === undefined ? next : fail(`${label} already configured`);

const TAINT_SET = new Set<string>(["clean", "untrusted"]);

export const isTaint = (v: JcsValue | undefined): v is Taint => typeof v === "string" && TAINT_SET.has(v);

export const reqObj = (v: JcsValue | undefined, label: string): JcsObject =>
  isJcsObjectValueCore(v) ? v : fail(`${label} must be object`);

export const reqStr = (rec: JcsObject, k: string, label: string): string =>
  typeof rec[k] === "string" ? rec[k] : fail(`${label}.${k} must be string`);

export const reqNum = (rec: JcsObject, k: string, label: string): number =>
  typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : fail(`${label}.${k} must be finite number`);

export const optStr = (rec: JcsObject, k: string, label: string): string | undefined =>
  rec[k] === undefined ? undefined : reqStr(rec, k, label);

export const optStrArr = (rec: JcsObject, k: string, label: string): readonly string[] | undefined => {
  const v = rec[k];
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every((x): x is string => typeof x === "string") ? v : fail(`${label}.${k} must be string[]`);
};

export const reqArrObj = (v: JcsValue | undefined, label: string): readonly JcsObject[] =>
  Array.isArray(v) ? v.map((item) => reqObj(item, `${label}[]`)) : fail(`${label} must be array`);

const parseWindow = (raw: JcsValue | undefined, label: string): ViewFenceWindow | undefined => {
  if (raw === undefined) return undefined;
  const w = reqObj(raw, label);
  const key_cell = optStr(w, "key_cell", label);
  const after_key = optStr(w, "after_key", label);
  const cut_key = optStr(w, "cut_key", label);
  const fields = optStrArr(w, "fields", label);
  return Object.freeze({
    ...(key_cell !== undefined ? { key_cell } : {}),
    ...(after_key !== undefined ? { after_key } : {}),
    ...(cut_key !== undefined ? { cut_key } : {}),
    ...(fields !== undefined ? { fields } : {}),
  });
};

const cleanPrecondition = (p: SignalPrecondition): SignalPrecondition => {
  if (p.expected_epoch !== undefined && (!Number.isInteger(p.expected_epoch) || p.expected_epoch < 0))
    return fail("expected_epoch must be non-negative int");
  const vf =
    p.view_fence !== undefined
      ? Object.freeze({
          view_id: assertNonEmptyCore(p.view_fence.view_id, "view_fence.view_id"),
          params: reqObj(assertStrictJcsCore(p.view_fence.params), "view_fence.params"),
          expected_result_sha256: assertNonEmptyCore(p.view_fence.expected_result_sha256, "view_fence.expected_result_sha256"),
          ...(p.view_fence.window !== undefined
            ? { window: parseWindow(assertStrictJcsCore(p.view_fence.window), "view_fence.window") }
            : {}),
        })
      : undefined;
  return Object.freeze({
    ...(p.expected_epoch !== undefined ? { expected_epoch: p.expected_epoch } : {}),
    ...(vf !== undefined ? { view_fence: vf } : {}),
  });
};

const parseTurnContext = (raw: JcsValue | undefined): TurnContextWire => {
  const c = reqObj(raw, "ctx");
  const taint = c["taint"];
  if (!isTaint(taint)) return fail("ctx.taint must be clean or untrusted");
  return {
    ts: reqNum(c, "ts", "ctx"),
    scope_key: reqStr(c, "scope_key", "ctx"),
    taint,
    corr_id: reqStr(c, "corr_id", "ctx"),
    epoch: reqNum(c, "epoch", "ctx"),
    partition_key: reqStr(c, "partition_key", "ctx"),
    permit_id: reqStr(c, "permit_id", "ctx"),
    signal_id: reqStr(c, "signal_id", "ctx"),
  };
};

export const parseTurnInput = (raw: JcsValue): TurnInputEnvelope => {
  const obj = reqObj(raw, "turn input");
  if (obj["state"] === undefined || obj["payload"] === undefined) return fail("turn input missing state or payload");
  const prefetched_views = Object.fromEntries(
    Object.entries(reqObj(obj["prefetched_views"], "prefetched_views")).map(([slot, v]): readonly [string, TurnViewData] => {
      const entry = reqObj(v, `prefetched_views.${slot}`);
      const window = parseWindow(entry["window"], `prefetched_views.${slot}.window`);
      return [
        slot,
        {
          items: reqArrObj(entry["items"], `prefetched_views.${slot}.items`),
          result_sha256: reqStr(entry, "result_sha256", slot),
          view_id: reqStr(entry, "view_id", slot),
          params: reqObj(entry["params"], `${slot}.params`),
          ...(window !== undefined ? { window } : {}),
        },
      ];
    }),
  );
  return {
    state: obj["state"] ?? null,
    message: reqStr(obj, "message", "turn input"),
    payload: obj["payload"] ?? null,
    prefetched_views,
    ctx: parseTurnContext(obj["ctx"]),
  };
};

export const buildHandle =
  (manifest: CellManifest, dispatchMap: ReadonlyMap<string, HandlerFn>, sha256: (data: string) => string) =>
  (input: TurnInputEnvelope): TurnOutputEnvelope => {
    const fn = dispatchMap.get(input.message);
    if (fn === undefined) return fail(`unknown message ${input.message} on ${manifest.id}`);
    const logs: string[] = [];
    let seq = 0;
    const routeSelf = (target: string): string => {
      if (manifest.concurrency.mode !== "partitioned" || input.ctx.partition_key.length === 0) return target;
      const parsed = parseSignalTarget(target);
      return parsed.kind === "cell" && parsed.cellId === manifest.id && parsed.partitionKey === undefined
        ? `${parsed.cellId}:${input.ctx.partition_key}.${parsed.msgName}`
        : target;
    };
    const makeSend = (target: string, payload: JcsValue | object, opts?: CellSendOptions): Effect => {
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
        payload: assertStrictJcsCore(payload),
        ...(opts?.deliverAt !== undefined ? { deliver_at: opts.deliverAt } : {}),
        ...(opts?.replyTo !== undefined ? { reply_to: routeSelf(opts.replyTo) } : {}),
        ...(opts?.cancelKey !== undefined ? { cancel_key: assertNonEmptyCore(opts.cancelKey, "cancelKey") } : {}),
        ...(opts?.dedupKey !== undefined ? { dedup_key: assertNonEmptyCore(opts.dedupKey, "dedupKey") } : {}),
        ...(opts?.precondition !== undefined ? { precondition: cleanPrecondition(opts.precondition) } : {}),
      });
    };
    const ctx: CellContext = Object.freeze({
      ts: input.ctx.ts,
      scopeKey: input.ctx.scope_key,
      taint: input.ctx.taint,
      corrId: input.ctx.corr_id,
      epoch: input.ctx.epoch,
      partitionKey: input.ctx.partition_key,
      uuid: () => deriveTurnUuidCore(input.ctx.permit_id, input.ctx.signal_id, seq++, sha256),
      log: (message: string) => {
        logs.push(String(message));
      },
      self: <TMsg extends string>(msg: TMsg): `${string}.${TMsg}` => `${manifest.id}.${msg}`,
      mutate: (nextState: JcsValue | object) =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot mutate")
          : Object.freeze({ kind: "Mutate", mode: "set", next_state: assertStrictJcsCore(nextState) }),
      delete: () =>
        manifest.concurrency.mode === "stateless"
          ? fail("stateless cell cannot delete")
          : Object.freeze({ kind: "Mutate", mode: "delete" }),
      send: makeSend,
      cancel: (cancelKey: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "cancel_key", match_value: assertNonEmptyCore(cancelKey, "cancelKey") }),
      cancelSelfCorr: (corrId?: string) =>
        Object.freeze({ kind: "Cancel", match_kind: "corr_id", match_value: assertNonEmptyCore(corrId ?? input.ctx.corr_id, "corrId") }),
      io: (resourceId: string, op: string, request: JcsValue | object, replyTo: string) =>
        Object.freeze({
          kind: "Io",
          resource_id: assertSafeEntityIdCore(resourceId, "io resourceId"),
          op: assertSafeEntityIdCore(op, "io op"),
          request: assertStrictJcsCore(request),
          reply_to: routeSelf(replyTo),
        }),
      fail: (reason: string) => Object.freeze({ kind: "Fail", terminal_reason: assertNonEmptyCore(reason, "fail reason") }),
      awaitTimeout: (slot: string, delayMs: number, onTimeout: string, payload: JcsValue) =>
        Number.isFinite(delayMs) && delayMs >= 0
          ? Object.freeze([makeSend(routeSelf(onTimeout), payload, { deliverAt: input.ctx.ts + delayMs, cancelKey: slot })])
          : fail("timeout delayMs must be >= 0"),
      awaitIo: (resourceId: string, op: string, request: JcsValue | object, opts: CellAwaitIoOptions<`${string}.${string}`>) =>
        Object.freeze([
          ctx.io(resourceId, op, request, opts.replyTo),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
            : []),
        ]),
      awaitSend: (target: string, payload: JcsValue | object, opts: CellAwaitSendOptions<`${string}.${string}`>) =>
        Object.freeze([
          makeSend(target, payload, opts),
          ...(opts.timeoutSlot !== undefined
            ? ctx.awaitTimeout(opts.timeoutSlot, opts.timeoutMs, opts.onTimeout, opts.timeoutPayload ?? null)
            : []),
        ]),
    });
    const views = Object.freeze(
      Object.fromEntries(
        Object.entries(input.prefetched_views).map(([slot, data]): readonly [string, CellViewSlot] => [
          slot,
          Object.freeze({
            items: Object.freeze(data.items),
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
    const effects = flattenEffects(
      Reflect.apply(fn, undefined, [Object.freeze({ state: input.state, payload: input.payload, views, ctx })]),
    );
    return Object.freeze({ effects, logs: Object.freeze(logs) });
  };

export function executeWorkerTurnCore(cellModule: BuiltCellModule, input: JcsValue): TurnOutputEnvelope {
  const out = cellModule.handle(parseTurnInput(input));
  return typeof out === "object" && out !== null && Array.isArray(out.effects) && Array.isArray(out.logs)
    ? out
    : fail("corrupt TurnOutputEnvelope");
}
