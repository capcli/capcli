import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
import { assertStrictJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import {
  type ExitCode,
  type FramePayload,
  type JsonObject,
  OUTCOME_TO_EXIT_CODE,
  type TransportErrorPayload,
  type TransportFrameKind,
  type TransportInvocationInput,
  type TransportInvocationResult,
  type TransportOutcome,
} from "@dyffr/contracts";
import { assertJcsObjectCore } from "./dyffr.core";

const optStr = (rec: JcsObject, k: string): string | undefined => (typeof rec[k] === "string" ? rec[k] : undefined);
const optNum = (rec: JcsObject, k: string): number | undefined =>
  typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : undefined;

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && value in OUTCOME_TO_EXIT_CODE;
}

function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
  return typeof value === "number" && Object.values(OUTCOME_TO_EXIT_CODE).some((exit) => exit === value);
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
  if (val === null) return undefined;
  if (!isJcsObject(val) || typeof val["code"] !== "string" || typeof val["hint"] !== "string") {
    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport error payload");
  }
  const retryAfterMs = optNum(val, "retry_after_ms");
  const expected = optStr(val, "expected");
  const actual = optStr(val, "actual");
  const opId = optStr(val, "op_id");
  return {
    code: val["code"],
    retryable: val["retryable"] === true,
    trace_id: optStr(val, "trace_id") ?? "",
    hint: val["hint"],
    ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
    ...(opId !== undefined ? { op_id: opId } : {}),
  };
}

function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
  if (frameRaw === null) return undefined;
  if (
    !isJcsObject(frameRaw) ||
    !isFrameKind(frameRaw["kind"]) ||
    (frameRaw["token"] !== null && typeof frameRaw["token"] !== "string") ||
    typeof frameRaw["text"] !== "string" ||
    typeof frameRaw["json"] !== "string"
  ) {
    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport frame");
  }
  return { kind: frameRaw["kind"], token: frameRaw["token"], text: frameRaw["text"], json: frameRaw["json"] };
}

export function decodeTransportResultCore(raw: string): {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  const obj = assertJcsObjectCore(parseJcs(raw));
  if (!isTransportOutcome(obj["outcome"]) || !isTransportExitCode(obj["exitCode"])) {
    throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
  }
  const entitiesRaw = obj["renderEntities"];
  if (entitiesRaw !== undefined && (!Array.isArray(entitiesRaw) || !entitiesRaw.every(isJcsObject))) {
    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport renderEntities");
  }
  const renderEntities: readonly JsonObject[] | undefined = entitiesRaw;
  const rawClientFiles = obj["clientFiles"];
  if (rawClientFiles !== undefined && rawClientFiles !== null && !isJcsObject(rawClientFiles)) {
    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport clientFiles");
  }
  const filesRaw = isJcsObject(rawClientFiles) ? rawClientFiles : {};
  const clientFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(filesRaw)) {
    if (typeof v !== "string") throw createCapcliError("E_IO_UPSTREAM", `corrupt clientFiles entry ${k}`);
    clientFiles[k] = v;
  }
  return {
    result: {
      outcome: obj["outcome"],
      exitCode: obj["exitCode"],
      error: toTransportError(obj["error"] ?? null),
      renderEntities,
      frame: toTransportFrame(obj["frame"] ?? null),
    },
    clientFiles,
  };
}

export function stripUndefinedArgsCore(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
  const out: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function buildWireTransportEnvelopeCore(
  input: TransportInvocationInput,
  args: Record<string, JcsValue>,
  permitToken: string | undefined,
  sessionFromEnv: string | undefined,
  wireArchive: JcsObject,
): JcsObject {
  const headers: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
  if (sessionFromEnv !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = sessionFromEnv;
  const sync: Record<string, JcsValue> = {};
  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
  return {
    kind: "transport",
    ...wireArchive,
    input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null },
  };
}

export function encodeTransportResultCore(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
  if (res.error !== undefined)
    out["error"] = assertStrictJcs(Object.fromEntries(Object.entries(res.error).filter(([, v]) => v !== undefined)));
  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
  if (res.frame !== undefined) out["frame"] = { ...res.frame };
  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
  return out;
}
