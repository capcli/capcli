import {
  type CapcliVerb,
  type CliJsonSchema,
  type JcsObject,
  type JcsValue,
  type OutputFormat,
  type TransportCommandSpec,
  allowedSyncWireKeysCore,
  contractError,
  isArrayOf,
  resolveCommandSpec,
  validateMcpArgsCore,
  wireStr,
} from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";

interface McpToolShape {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: CliJsonSchema;
}

interface PreparedMcpCall {
  readonly args: JcsObject;
  readonly sync: AxisFlags;
  readonly format: OutputFormat;
}

const SYNC_SCHEMA_PROPS: Readonly<Record<string, CliJsonSchema>> = {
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

function syncSchema(verb: CapcliVerb, kind: TransportCommandSpec["kind"]): CliJsonSchema {
  const props: Record<string, CliJsonSchema> = {};
  for (const key of allowedSyncWireKeysCore(verb, kind)) {
    const prop = SYNC_SCHEMA_PROPS[key];
    if (prop !== undefined) props[key] = prop;
  }
  return { type: "object", properties: props, additionalProperties: false };
}

export function transformMcpTools(commands: readonly TransportCommandSpec[]): readonly McpToolShape[] {
  return commands.map((cmd) => {
    const verb: CapcliVerb = resolveCommandSpec(cmd.name)?.verb ?? "query";
    return {
      name: cmd.name,
      description: cmd.description ?? `${cmd.kind} ${cmd.name}`,
      inputSchema: {
        type: "object",
        properties: { ...cmd.input_schema.properties, _sync: syncSchema(verb, cmd.kind) },
        additionalProperties: false,
      },
    };
  });
}

export function prepareMcpToolCall(cmd: TransportCommandSpec, rawArgs: JcsObject): PreparedMcpCall {
  const verb = resolveCommandSpec(cmd.name)?.verb;
  if (verb === undefined) throw contractError(`unknown tool ${JSON.stringify(cmd.name)}`);
  const { args, sync } = validateMcpArgsCore(verb, cmd.arg_keys, cmd.kind, rawArgs);
  const format = sync["format"] === "json" || sync["format"] === "human" ? sync["format"] : "compact";
  const fieldsRaw = sync["fields"];
  const budgetRaw = sync["budget"];
  const axis: AxisFlags = {
    format,
    ...(wireStr(sync, "since") !== undefined ? { since: wireStr(sync, "since") } : {}),
    ...(wireStr(sync, "have") !== undefined ? { have: wireStr(sync, "have") } : {}),
    ...(wireStr(sync, "repair") !== undefined ? { repair: wireStr(sync, "repair") } : {}),
    ...(isArrayOf<JcsValue>(fieldsRaw) ? { fields: fieldsRaw.filter((f): f is string => typeof f === "string") } : {}),
    ...(typeof budgetRaw === "number" ? { budget: budgetRaw } : {}),
    ...(wireStr(sync, "after") !== undefined ? { after: wireStr(sync, "after") } : {}),
    ...(wireStr(sync, "ifState") !== undefined ? { ifState: wireStr(sync, "ifState") } : {}),
  };
  return { args, sync: axis, format };
}
