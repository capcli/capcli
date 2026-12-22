import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CliFlagSpec,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type Principal,
  TOKEN_CAGE,
  TRANSPORT_HEADERS,
  createCapcliError,
  getDotPath,
  isJcsObject,
  specAppliesToVerb,
} from "@capcli/protocol";
import type {
  JsonSchemaObject,
  JsonSchemaProperty,
  TransportCapabilities,
  TransportCommandSpec,
  TransportInvocationInput,
} from "@dyffr/contracts";

export const TRANSPORT_CAPABILITIES_CORE: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };

const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
  string: "string",
  boolean: "boolean",
  number: "number",
  string_list: "array",
};

const PROP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  format: "output format; honored: json returns JSON text, compact/human return text (same as _sync.format)",
  help: "paged verb help; only action flag besides format; page with _sync.after=<line offset> and _sync.budget=<tokens>",
  budget: "sync frame token budget, integer 1..500 (same as _sync.budget)",
  fields: "selected fields as string[] (same as _sync.fields)",
  params:
    "query params as a JSON object string; params.limit is an integer 1..200; reserved cursor/cursor_priority/offset/after/scope_key/cut_key rejected",
  payload: "emit payload as a JSON object string",
};

const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
  type: spec.integer === true ? "integer" : KIND_TYPE_MAP[spec.kind],
  description: PROP_DESCRIPTIONS[spec.wireKey] ?? spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
});

export function buildTransportCommands(): readonly TransportCommandSpec[] {
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, JsonSchemaProperty> = {};
    for (const k of cmd.positionalKeys) {
      if (k !== "arg" || cmd.verb === "permit" || cmd.verb === "data")
        props[k] = { type: "string", description: PROP_DESCRIPTIONS[k] ?? `${cmd.verb} ${k}` };
    }
    for (const f of CLI_FLAG_SPECS) {
      if (f.cliOnly !== true && specAppliesToVerb(f, cmd.verb)) props[f.wireKey] = toPropSchema(f);
    }
    const inputSchema: JsonSchemaObject = {
      type: "object",
      properties: props,
      required: cmd.requiredWireKeys,
      additionalProperties: false,
    };
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      inputSchema,
      requireOpId: false,
      argKeys: Object.keys(props),
    };
  });
}

function isAgentHarnessVar(key: string, val: string | undefined): boolean {
  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
}

export function isAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
}

export function resolveEffectiveTty(isTty: boolean, principal: Principal, envVars: Readonly<Record<string, string | undefined>>): boolean {
  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm && !isAgentHarnessEnv(envVars);
}

const SESSION_ID_RE = /^[A-Za-z0-9._:@/-]+$/;

export function resolveSessionId(
  explicitSession: string | undefined,
  envVars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
      "caller",
      candidate.length,
      FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    );
  }
  if (!SESSION_ID_RE.test(candidate)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "session id contains disallowed characters", "caller");
  }
  return candidate;
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`,
      "caller",
      tokens,
      tokenCeil,
    );
  if (bytes > byteCeil)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`,
      "caller",
      bytes,
      byteCeil,
    );
}

const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf", readonly [number, number]>> = {
  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
};

export function assertTokenCage(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  if (kind === "json") {
    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
      throw createCapcliError(
        "E_NEEDS_INPUT",
        `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
        "caller",
        utf8Bytes,
        TOKEN_CAGE.ENVELOPE_MAX_BYTES,
      );
    }
    return;
  }
  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
  enforceCage(Math.ceil(utf8Bytes / 4), tokCeil, utf8Bytes, byteCeil, kind);
}

export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
  return envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : `${workspaceDir}/.capcli`;
}

export function assertJcsObject(value: JcsValue | null): JcsObject {
  if (!isJcsObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  return value;
}

export function hasRequestedOutFile(input: TransportInvocationInput): boolean {
  const outArg = input.args["out"];
  const headerOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
}

export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  if (!dot.found) throw createCapcliError("E_CONTRACT_VIOLATION", `pick path not found: ${pickPath}`);
  return dot.value;
}
