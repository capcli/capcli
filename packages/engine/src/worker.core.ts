import {
  DiagCode,
  type Effect,
  type JcsObject,
  type JcsValue,
  type TurnOutputEnvelope,
  type UpcastOutputEnvelope,
  createCapcliError,
  decodePrecondition,
  errorMessageOfCore,
  isArrayOf,
  isJcsObject,
  optNum,
  optStr,
  reqNonEmptyStr,
} from "@capcli/protocol";

const EFFECT_DECODERS: Readonly<Record<string, (e: JcsObject) => Effect>> = {
  Mutate: (e) => {
    if (e["mode"] === "delete") return { kind: "Mutate", mode: "delete" };
    if (e["mode"] === "set" && Object.hasOwn(e, "next_state")) return { kind: "Mutate", mode: "set", next_state: e["next_state"] ?? null };
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid Mutate effect", culprit: "cell" });
  },
  Send: (e) => {
    if (!Object.hasOwn(e, "payload"))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "Send missing payload", culprit: "cell" });
    const pre = e["precondition"];
    if (pre !== undefined && !isJcsObject(pre))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "Send precondition must be object", culprit: "cell" });
    const deliverAt = optNum(e, "deliver_at");
    const replyTo = optStr(e, "reply_to");
    const cancelKey = optStr(e, "cancel_key");
    const dedupKey = optStr(e, "dedup_key");
    return {
      kind: "Send",
      target: reqNonEmptyStr(e, "target"),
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
    if (mk !== "cancel_key" && mk !== "corr_id")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid Cancel match_kind", culprit: "cell" });
    return { kind: "Cancel", match_kind: mk, match_value: reqNonEmptyStr(e, "match_value") };
  },
  Io: (e) => {
    if (!Object.hasOwn(e, "request"))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "Io missing request", culprit: "cell" });
    return {
      kind: "Io",
      resource_id: reqNonEmptyStr(e, "resource_id"),
      op: reqNonEmptyStr(e, "op"),
      request: e["request"] ?? null,
      reply_to: reqNonEmptyStr(e, "reply_to"),
    };
  },
  Fail: (e) => {
    if (typeof e["terminal_reason"] !== "string")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid Fail reason", culprit: "cell" });
    return { kind: "Fail", terminal_reason: e["terminal_reason"] };
  },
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
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "turn output must contain effects[] and logs[]",
      culprit: "cell",
    });
  }
  if (!parsed["logs"].every((l): l is string => typeof l === "string"))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "turn logs must be string[]", culprit: "cell" });
  const effects = parsed["effects"].map((item) => {
    if (!isJcsObject(item) || typeof item["kind"] !== "string")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "effect must be object with kind", culprit: "cell" });
    const decoder = EFFECT_DECODERS[item["kind"]];
    if (decoder === undefined)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown effect kind ${item["kind"]}`, culprit: "cell" });
    try {
      return decoder(item);
    } catch (err) {
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: errorMessageOfCore(err), culprit: "cell" });
    }
  });
  return { effects, logs: parsed["logs"] };
}

export function decodeUpcastOutputCore(parsed: JcsValue): UpcastOutputEnvelope {
  if (!isJcsObject(parsed) || !Object.hasOwn(parsed, "value") || parsed["value"] === undefined) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "upcast output must contain value", culprit: "cell" });
  }
  return { value: parsed["value"] };
}
