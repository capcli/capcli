import {
  CapcliDomainError,
  type CapcliVerb,
  DiagCode,
  type JcsObject,
  type JcsValue,
  type JsonSchemaObject,
  type JsonSchemaProperty,
  type OutputFormat,
  type TransportCommandSpec,
  allowedSyncWireKeysCore,
  contractError,
  extractErrCode,
  isArrayOf,
  resolveCommandSpec,
  validateMcpArgsCore,
} from "@capcli/protocol";
import type { AxisFlags } from "./transport.types.js";

interface McpToolShape {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

interface PreparedMcpCall {
  readonly args: JcsObject;
  readonly sync: AxisFlags;
  readonly format: OutputFormat;
}

function syncSchema(verb: CapcliVerb, kind: TransportCommandSpec["kind"]): JsonSchemaProperty {
  const allowed = allowedSyncWireKeysCore(verb, kind);
  const all: Record<string, JsonSchemaProperty> = {
    format: {
      type: "string",
      enum: ["compact", "json", "human"],
      description: "output format; honored: json returns JSON text, compact/human return text",
    },
    fields: { type: "array", items: { type: "string" }, description: "selected fields as string[]" },
    budget: { type: "integer", description: "sync frame token budget, integer 1..500; help page size with help:true" },
    after: { type: "string", description: "pagination cursor; with help:true, decimal help line offset" },
    since: { type: "string", description: "sync since cursor" },
    have: { type: "string", description: "sync have cursor" },
    repair: { type: "string", description: "sync repair subtree prefix token" },
    if_state: { type: "string", description: "conditional state guard" },
  };
  const props: Record<string, JsonSchemaProperty> = {};
  for (const key of allowed) {
    const prop = all[key];
    if (prop !== undefined) props[key] = prop;
  }
  return { type: "object", properties: props, additionalProperties: false };
}

export function transformMcpTools(commands: readonly TransportCommandSpec[]): readonly McpToolShape[] {
  return commands.map((cmd) => {
    const verb: CapcliVerb = resolveCommandSpec(cmd.name)?.verb ?? "query";
    const properties: Record<string, JsonSchemaProperty> = { ...cmd.inputSchema.properties };
    properties["_sync"] = syncSchema(verb, cmd.kind);
    return {
      name: cmd.name,
      description: cmd.description ?? `${cmd.kind} ${cmd.name}`,
      inputSchema: { type: "object", properties, additionalProperties: false },
    };
  });
}

const syncStr = (sync: Readonly<Record<string, JcsValue>>, key: string): string | undefined =>
  typeof sync[key] === "string" ? sync[key] : undefined;

/** Narrow the validated sync record into typed axis flags (closed key set). */
function axisFlagsOf(sync: Readonly<Record<string, JcsValue>>, format: OutputFormat): AxisFlags {
  const fieldsRaw = sync["fields"];
  const budgetRaw = sync["budget"];
  return {
    format,
    ...(syncStr(sync, "since") !== undefined ? { since: syncStr(sync, "since") } : {}),
    ...(syncStr(sync, "have") !== undefined ? { have: syncStr(sync, "have") } : {}),
    ...(syncStr(sync, "repair") !== undefined ? { repair: syncStr(sync, "repair") } : {}),
    ...(isArrayOf<JcsValue>(fieldsRaw) ? { fields: fieldsRaw.filter((f): f is string => typeof f === "string") } : {}),
    ...(typeof budgetRaw === "number" ? { budget: budgetRaw } : {}),
    ...(syncStr(sync, "after") !== undefined ? { after: syncStr(sync, "after") } : {}),
    ...(syncStr(sync, "ifState") !== undefined ? { ifState: syncStr(sync, "ifState") } : {}),
  };
}

export function prepareMcpToolCall(cmd: TransportCommandSpec, rawArgs: JcsObject): PreparedMcpCall {
  const verb = resolveCommandSpec(cmd.name)?.verb;
  if (verb === undefined) throw contractError(`unknown tool ${JSON.stringify(cmd.name)}`);
  const { args, sync } = validateMcpArgsCore(verb, cmd.argKeys, cmd.kind, rawArgs);
  const format = sync["format"] === "json" || sync["format"] === "human" ? sync["format"] : "compact";
  return { args, sync: axisFlagsOf(sync, format), format };
}

interface McpErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly trace_id?: string | undefined;
}

const RETRYABLE_CODES: readonly string[] = [DiagCode.E_STALE_FENCE, DiagCode.E_CAS_DRIFT, DiagCode.E_IO_RATE_LIMIT, DiagCode.E_TXN_TIMEOUT];

export function mcpErrorPayload(err: unknown): McpErrorPayload {
  if (err instanceof CapcliDomainError) {
    return {
      code: err.diagnostic.code,
      message: err.diagnostic.remedy,
      retryable: err.diagnostic.retryable ?? RETRYABLE_CODES.includes(err.diagnostic.code),
    };
  }
  const code = extractErrCode(err);
  const message = err instanceof Error ? err.message : String(err);
  return { code: code ?? DiagCode.E_CONTRACT_VIOLATION, message, retryable: false };
}
