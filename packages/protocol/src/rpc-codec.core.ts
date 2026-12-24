import { assertClosedKeys } from "./decode.core.js";
import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { parseJcs } from "./jcs.core.js";
import { isArrayOf, isJcsObject, objectValues, stripUndefined } from "./primitives.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export interface WireEnvelopeInput {
  readonly command: string;
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly sync: JcsObject;
  readonly traceId: string;
  readonly authHeader: string | null;
}

export function buildWireEnvelopeCore(kind: string, envelopeFields: JcsObject, input: WireEnvelopeInput): JcsObject {
  const headers: Record<string, JcsValue> = { ...input.headers };
  return {
    kind,
    ...envelopeFields,
    input: stripUndefined({
      command: input.command,
      args: input.args,
      headers,
      sync: input.sync,
      traceId: input.traceId,
      authHeader: input.authHeader,
    }),
  };
}

export type WireEnvelopeFail = (detail: string) => never;

const wireEnvelopeFail: WireEnvelopeFail = (detail: string): never => {
  throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `invalid RPC transport envelope: ${detail}` });
};

function parseWireEnvelopeCore(
  raw: string,
  allowedKeys: readonly string[],
  label: string,
  fail: WireEnvelopeFail = wireEnvelopeFail,
): JcsObject {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(raw);
  } catch {
    return fail(`${label} is not valid JSON`);
  }
  if (!isJcsObject(parsed)) return fail(`${label} is not a JSON object`);
  assertClosedKeys(parsed, allowedKeys, label, fail);
  return parsed;
}

interface DecodeResultFrameOpts {
  readonly allowedKeys: readonly string[];
  readonly label: string;
  readonly outcomeExitCodes: Readonly<Record<string, number>>;
  readonly fail?: WireEnvelopeFail | undefined;
}

const assertOutcomeExit = (obj: JcsObject, opts: DecodeResultFrameOpts, fail: WireEnvelopeFail): string => {
  const outcome = obj["outcome"];
  const exitCode = obj["exitCode"];
  const outcomes = objectValues(opts.outcomeExitCodes).filter((v): v is number => typeof v === "number");
  if (typeof outcome !== "string" || opts.outcomeExitCodes[outcome] === undefined || typeof exitCode !== "number") {
    return fail(`${opts.label} has missing or unknown outcome/exitCode`);
  }
  if (!outcomes.includes(exitCode)) return fail(`${opts.label} exitCode ${exitCode} is not a known exit code`);
  return outcome;
};

const assertErrorPresence = (obj: JcsObject, outcome: string, fail: WireEnvelopeFail): void => {
  const error = obj["error"];
  if (outcome === "OK" && error !== undefined) fail("OK outcome carries an error");
  if (outcome !== "OK" && error === undefined) fail(`${outcome} outcome carries no error`);
};

const assertFrameShape = (obj: JcsObject, fail: WireEnvelopeFail): void => {
  const frame = obj["frame"];
  if (frame === undefined) return;
  if (!isJcsObject(frame)) fail("frame is not an object");
  if (typeof frame["json"] !== "string") fail("frame.json is not a string");
  try {
    parseJcs(frame["json"]);
  } catch {
    fail("frame.json is not valid JSON");
  }
};

const assertRenderEntities = (obj: JcsObject, fail: WireEnvelopeFail): void => {
  const entities = obj["renderEntities"];
  if (entities !== undefined && (!isArrayOf(entities) || !entities.every(isJcsObject))) fail("renderEntities is corrupt");
};

export function decodeResultFrameCore(raw: string, opts: DecodeResultFrameOpts): JcsObject {
  const fail = opts.fail ?? wireEnvelopeFail;
  const obj = parseWireEnvelopeCore(raw, opts.allowedKeys, opts.label, fail);
  const outcome = assertOutcomeExit(obj, opts, fail);
  assertErrorPresence(obj, outcome, fail);
  assertFrameShape(obj, fail);
  assertRenderEntities(obj, fail);
  return obj;
}
