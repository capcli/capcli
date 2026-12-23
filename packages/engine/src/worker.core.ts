import {
  DiagCode,
  type Effect,
  type JcsObject,
  type JcsValue,
  type TurnOutputEnvelope,
  type UpcastOutputEnvelope,
  createCapcliError,
  decodePrecondition,
  isArrayOf,
  isJcsObject,
  optNum,
  optStr,
  reqNonEmptyStr,
} from "@capcli/protocol";

const failEffect = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "cell" });
};
const cellField = <T>(fn: (o: JcsObject, k: string) => T, o: JcsObject, k: string): T => {
  try {
    return fn(o, k);
  } catch (err) {
    return failEffect(err instanceof Error ? err.message : String(err));
  }
};

const EFFECT_DECODERS: Readonly<Record<string, (e: JcsObject) => Effect>> = {
  Mutate: (e) => {
    if (e["mode"] === "delete") return { kind: "Mutate", mode: "delete" };
    if (e["mode"] === "set" && Object.hasOwn(e, "next_state")) return { kind: "Mutate", mode: "set", next_state: e["next_state"] ?? null };
    return failEffect("invalid Mutate effect");
  },
  Send: (e) => {
    if (!Object.hasOwn(e, "payload")) return failEffect("Send missing payload");
    const pre = e["precondition"];
    if (pre !== undefined && !isJcsObject(pre)) return failEffect("Send precondition must be object");
    const deliverAt = cellField(optNum, e, "deliver_at");
    const replyTo = cellField(optStr, e, "reply_to");
    const cancelKey = cellField(optStr, e, "cancel_key");
    const dedupKey = cellField(optStr, e, "dedup_key");
    return {
      kind: "Send",
      target: cellField(reqNonEmptyStr, e, "target"),
      payload: e["payload"] ?? null,
      ...(deliverAt !== undefined ? { deliver_at: deliverAt } : {}),
      ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
      ...(cancelKey !== undefined ? { cancel_key: cancelKey } : {}),
      ...(dedupKey !== undefined ? { dedup_key: dedupKey } : {}),
      ...(pre !== undefined ? { precondition: decodePrecondition(pre, "Send.precondition", { culprit: "cell" }) } : {}),
    };
  },
  Cancel: (e) => {
    const mk = e["match_kind"];
    if (mk !== "cancel_key" && mk !== "corr_id") return failEffect("invalid Cancel match_kind");
    return { kind: "Cancel", match_kind: mk, match_value: cellField(reqNonEmptyStr, e, "match_value") };
  },
  Io: (e) => {
    if (!Object.hasOwn(e, "request")) return failEffect("Io missing request");
    return {
      kind: "Io",
      resource_id: cellField(reqNonEmptyStr, e, "resource_id"),
      op: cellField(reqNonEmptyStr, e, "op"),
      request: e["request"] ?? null,
      reply_to: cellField(reqNonEmptyStr, e, "reply_to"),
    };
  },
  Fail: (e) => ({
    kind: "Fail",
    terminal_reason: typeof e["terminal_reason"] === "string" ? e["terminal_reason"] : failEffect("invalid Fail reason"),
  }),
};

export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
  if (bytesLength > ceilingBytes) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `worker payload ${bytesLength} bytes exceeds ${ceilingBytes}`,
      culprit: "cell",
      measured: bytesLength,
      ceiling: ceilingBytes,
    });
  }
}

export function decodeTurnOutputCore(parsed: JcsValue): TurnOutputEnvelope {
  if (!isJcsObject(parsed) || !isArrayOf(parsed["effects"]) || !isArrayOf(parsed["logs"])) {
    return failEffect("turn output must contain effects[] and logs[]");
  }
  if (!parsed["logs"].every((l): l is string => typeof l === "string")) return failEffect("turn logs must be string[]");
  const effects = parsed["effects"].map((item) => {
    if (!isJcsObject(item) || typeof item["kind"] !== "string") return failEffect("effect must be object with kind");
    const decoder = EFFECT_DECODERS[item["kind"]];
    return decoder !== undefined ? decoder(item) : failEffect(`unknown effect kind ${item["kind"]}`);
  });
  return { effects, logs: parsed["logs"] };
}

export function decodeUpcastOutputCore(parsed: JcsValue): UpcastOutputEnvelope {
  if (!isJcsObject(parsed) || !Object.hasOwn(parsed, "value") || parsed["value"] === undefined) {
    return failEffect("upcast output must contain value");
  }
  return { value: parsed["value"] };
}
