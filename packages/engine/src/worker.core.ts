import {
  type Effect,
  type JcsObject,
  type JcsValue,
  type TurnOutputEnvelope,
  type UpcastOutputEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject } from "@capcli/sdk";

const failEffect = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg, "cell");
};
const reqNonEmptyStr = (o: JcsObject, k: string): string => {
  const v = o[k];
  return typeof v === "string" && v.length > 0 ? v : failEffect(`effect missing ${k}`);
};
const optStr = (o: JcsObject, k: string): string | undefined => {
  const v = o[k];
  if (v === undefined) return undefined;
  return typeof v === "string" ? v : failEffect(`effect ${k} must be string`);
};
const optNum = (o: JcsObject, k: string): number | undefined => {
  const v = o[k];
  if (v === undefined) return undefined;
  return typeof v === "number" && Number.isFinite(v) ? v : failEffect(`effect ${k} must be finite number`);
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
    return {
      kind: "Send",
      target: reqNonEmptyStr(e, "target"),
      payload: e["payload"] ?? null,
      deliver_at: optNum(e, "deliver_at"),
      reply_to: optStr(e, "reply_to"),
      cancel_key: optStr(e, "cancel_key"),
      dedup_key: optStr(e, "dedup_key"),
      precondition:
        pre !== undefined
          ? {
              expected_epoch: optNum(pre, "expected_epoch"),
              view_fence: isJcsObject(pre["view_fence"])
                ? (pre["view_fence"] as unknown as NonNullable<Extract<Effect, { kind: "Send" }>["precondition"]>["view_fence"])
                : undefined,
            }
          : undefined,
    };
  },
  Cancel: (e) => {
    const mk = e["match_kind"];
    if (mk !== "cancel_key" && mk !== "corr_id") return failEffect("invalid Cancel match_kind");
    return { kind: "Cancel", match_kind: mk, match_value: reqNonEmptyStr(e, "match_value") };
  },
  Io: (e) => {
    if (!Object.hasOwn(e, "request")) return failEffect("Io missing request");
    return {
      kind: "Io",
      resource_id: reqNonEmptyStr(e, "resource_id"),
      op: reqNonEmptyStr(e, "op"),
      request: e["request"] ?? null,
      reply_to: reqNonEmptyStr(e, "reply_to"),
    };
  },
  Fail: (e) => ({
    kind: "Fail",
    terminal_reason: typeof e["terminal_reason"] === "string" ? e["terminal_reason"] : failEffect("invalid Fail reason"),
  }),
};

export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
  if (bytesLength > ceilingBytes) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `worker payload ${bytesLength} bytes exceeds ${ceilingBytes}`,
      "cell",
      bytesLength,
      ceilingBytes,
    );
  }
}

export function decodeTurnOutputCore(parsed: JcsValue): TurnOutputEnvelope {
  if (!isJcsObject(parsed) || !Array.isArray(parsed["effects"]) || !Array.isArray(parsed["logs"])) {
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
