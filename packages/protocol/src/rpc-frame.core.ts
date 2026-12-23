import { parseJcs } from "./jcs.core.js";
import { isJcsObject } from "./primitives.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export type TokenEq = (a: string, b: string) => boolean;

type FrameRecord = Record<string, JcsValue>;

const presentedToken = (raw: JcsValue | undefined): { readonly token: string | null; readonly malformed: boolean } => {
  if (raw === undefined || raw === null || raw === "") return { token: null, malformed: false };
  if (typeof raw !== "string") return { token: null, malformed: true };
  const match = /^Bearer ([^\s]+)$/i.exec(raw);
  if (match?.[1] !== undefined) return { token: match[1], malformed: false };
  if (/^Bearer(\s|$)/i.test(raw) || /\s/.test(raw)) return { token: null, malformed: true };
  return { token: raw, malformed: false };
};

const tokenConflicts = (raw: JcsValue | undefined, token: string, eq: TokenEq): boolean => {
  const presented = presentedToken(raw);
  return presented.malformed || (presented.token !== null && !eq(presented.token, token));
};

function bindControlFrame(frame: JcsObject, token: string, eq: TokenEq): string | null {
  if (tokenConflicts(frame["permit_token"], token, eq)) return null;
  const bound: FrameRecord = { ...frame, permit_token: presentedToken(frame["permit_token"]).token ?? token };
  return JSON.stringify(bound);
}

function bindTransportFrame(frame: JcsObject, token: string, eq: TokenEq): string | null {
  const rawInput = frame["input"];
  if (!isJcsObject(rawInput)) return JSON.stringify(frame);
  if (tokenConflicts(rawInput["authHeader"], token, eq)) return null;
  const rawArgs = rawInput["args"];
  if (isJcsObject(rawArgs) && tokenConflicts(rawArgs["permit"], token, eq)) return null;
  const authHeader = presentedToken(rawInput["authHeader"]).token === null ? `Bearer ${token}` : rawInput["authHeader"];
  return JSON.stringify({ ...frame, input: { ...rawInput, authHeader } });
}

export function bindBearerToFrame(body: string, token: string | null, eq: TokenEq): string | null {
  if (token === null) return body;
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(body);
  } catch {
    return body;
  }
  if (!isJcsObject(parsed)) return body;
  if (parsed["kind"] === "control") return bindControlFrame(parsed, token, eq);
  if (parsed["kind"] === "transport") return bindTransportFrame(parsed, token, eq);
  return body;
}
