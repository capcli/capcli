import { CLI_COMMAND_SPECS, CLI_FLAG_SPECS, specAppliesToVerb } from "./cli-flags.core.js";
import type { CliFlagSpec, CliJsonSchema, TransportCapabilities, TransportCommandSpec } from "./protocol.types.js";

export const TRANSPORT_CAPABILITIES: TransportCapabilities = { baseline: true, merkle: true, wal: false, gate: false };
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
const toPropSchema = (spec: CliFlagSpec): CliJsonSchema => ({
  type: spec.integer === true ? "integer" : KIND_TYPE_MAP[spec.kind],
  description: PROP_DESCRIPTIONS[spec.wire_key] ?? spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enum_values !== undefined ? { enum: spec.enum_values } : {}),
});
export function buildTransportCommands(): readonly TransportCommandSpec[] {
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, CliJsonSchema> = {};
    for (const k of cmd.positional_keys) {
      if (k !== "arg" || cmd.verb === "permit" || cmd.verb === "data")
        props[k] = { type: "string", description: PROP_DESCRIPTIONS[k] ?? `${cmd.verb} ${k}` };
    }
    for (const f of CLI_FLAG_SPECS) {
      if (f.cli_only !== true && f.wire_only !== true && specAppliesToVerb(f, cmd.verb)) props[f.wire_key] = toPropSchema(f);
    }
    const input_schema: TransportCommandSpec["input_schema"] = {
      type: "object",
      properties: props,
      required: cmd.required_wire_keys,
      additionalProperties: false,
    };
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      input_schema,
      require_op_id: false,
      arg_keys: Object.keys(props),
    };
  });
}
