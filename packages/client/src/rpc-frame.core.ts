import { type JcsObject, type JcsValue, isPlainObject, parseJcs } from "@capcli/protocol";
import { timingSafeTokenEq } from "./http-request.core.js";

type FrameRecord = Record<string, JcsValue>;

const presentedToken = (raw: JcsValue | undefined): { readonly token: string | null; readonly malformed: boolean } => {
  if (raw === undefined || raw === null || raw === "") return { token: null, malformed: false };
  if (typeof raw !== "string") return { token: null, malformed: true };
  const match = /^Bearer ([^\s]+)$/i.exec(raw);
  if (match?.[1] !== undefined) return { token: match[1], malformed: false };
  if (/^Bearer(\s|$)/i.test(raw) || /\s/.test(raw)) return { token: null, malformed: true };
  return { token: raw, malformed: false };
};

const tokenConflicts = (raw: JcsValue | undefined, token: string): boolean => {
  const presented = presentedToken(raw);
  return presented.malformed || (presented.token !== null && !timingSafeTokenEq(presented.token, token));
};

function bindControlFrame(frame: JcsObject, token: string): string | null {
  if (tokenConflicts(frame["permit_token"], token)) return null;
  const bound: FrameRecord = { ...frame, permit_token: presentedToken(frame["permit_token"]).token ?? token };
  return JSON.stringify(bound);
}

function bindTransportFrame(frame: JcsObject, token: string): string | null {
  const rawInput = frame["input"];
  if (!isPlainObject(rawInput)) return JSON.stringify(frame);
  if (tokenConflicts(rawInput["authHeader"], token)) return null;
  const rawArgs = rawInput["args"];
  if (isPlainObject(rawArgs) && tokenConflicts(rawArgs["permit"], token)) return null;
  const authHeader = presentedToken(rawInput["authHeader"]).token === null ? `Bearer ${token}` : rawInput["authHeader"];
  return JSON.stringify({ ...frame, input: { ...rawInput, authHeader } });
}

export function bindBearerToFrameCore(body: string, token: string | null): string | null {
  if (token === null) return body;
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(body);
  } catch {
    return body;
  }
  if (!isPlainObject(parsed)) return body;
  if (parsed["kind"] === "control") return bindControlFrame(parsed, token);
  if (parsed["kind"] === "transport") return bindTransportFrame(parsed, token);
  return body;
}
