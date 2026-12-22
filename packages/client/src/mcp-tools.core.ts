import {
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  type CliFlagSpec,
  type JcsObject,
  type JcsValue,
  type OutputFormat,
  canonicalizeJcs,
  createCapcliError,
  findCliFlagSpec,
  isJcsObject,
  resolveCommandSpec,
  specAppliesToVerb,
  suggestionSuffix,
  validateCliFlagValue,
} from "@capcli/protocol";
import type { AxisFlags, JsonObject, JsonSchemaObject, JsonSchemaProperty, TransportCommandSpec } from "@dyffr/contracts";

export interface McpToolShape {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

export interface PreparedMcpCall {
  readonly args: JsonObject;
  readonly sync: AxisFlags;
  readonly format: OutputFormat;
}

const contractError = (message: string): Error => createCapcliError("E_CONTRACT_VIOLATION", message, "caller");

const SYNC_ARG_KEYS: Readonly<Record<string, string>> = {
  format: "format",
  since: "since",
  have: "have",
  repair: "repair",
  fields: "fields",
  budget: "budget",
  after: "after",
  if_state: "ifState",
};

const SYNC_WIRE_KEYS: Readonly<Record<string, string>> = {
  format: "format",
  since: "since",
  have: "have",
  repair: "repair",
  fields: "fields",
  budget: "budget",
  after: "after",
  if_state: "ifState",
};

const UNSUPPORTED_SYNC_KEYS: readonly string[] = ["plan", "allow_racy_cas", "op_id", "until", "timeout"];

function allowedSyncWireKeys(verb: CapcliVerb, kind: TransportCommandSpec["kind"]): readonly string[] {
  const keys = ["format", "fields", "budget", "after"];
  if (kind === "query") keys.push("since", "have", "repair");
  if (verb === "emit") keys.push("if_state");
  return keys;
}

function syncSchema(verb: CapcliVerb, kind: TransportCommandSpec["kind"]): JsonSchemaProperty {
  const props: Record<string, JsonSchemaProperty> = {
    format: {
      type: "string",
      enum: ["compact", "json", "human"],
      description: "output format; honored: json returns JSON text, compact/human return text",
    },
    fields: { type: "array", items: { type: "string" }, description: "selected fields as string[]" },
    budget: { type: "integer", description: "sync frame token budget, integer 1..500; help page size with help:true" },
    after: { type: "string", description: "pagination cursor; with help:true, decimal help line offset" },
  };
  if (kind === "query") {
    props["since"] = { type: "string", description: "sync since cursor" };
    props["have"] = { type: "string", description: "sync have cursor" };
    props["repair"] = { type: "string", description: "sync repair subtree prefix token" };
  }
  if (verb === "emit") props["if_state"] = { type: "string", description: "conditional state guard" };
  return { type: "object", properties: props, additionalProperties: false };
}

export function transformMcpToolsCore(commands: readonly TransportCommandSpec[], tools: readonly McpToolShape[]): readonly McpToolShape[] {
  return tools.map((tool) => {
    const cmd = commands.find((candidate) => candidate.name === tool.name);
    const verb: CapcliVerb = resolveCommandSpec(tool.name)?.verb ?? "query";
    const kind = cmd?.kind ?? "query";
    const properties: Record<string, JsonSchemaProperty> = { ...tool.inputSchema.properties, _sync: syncSchema(verb, kind) };
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: { type: "object", properties, additionalProperties: false },
    };
  });
}

const positionalKeysFor = (verb: CapcliVerb): readonly string[] =>
  (resolveCommandSpec(verb)?.positionalKeys ?? []).filter(
    (key) => key !== "arg" || verb === "permit" || verb === "data" || verb === "init",
  );

const specForWireKey = (verb: CapcliVerb, wireKey: string): CliFlagSpec | undefined =>
  CLI_FLAG_SPECS.find((spec) => spec.wireKey === wireKey && spec.cliOnly !== true && specAppliesToVerb(spec, verb));

function validatedSyncValue(syncKey: string, raw: JcsValue): JcsValue {
  const verb: CapcliVerb = syncKey === "ifState" ? "emit" : "query";
  const flag = syncKey === "ifState" ? "--if-state" : `--${syncKey}`;
  const spec = findCliFlagSpec(verb, flag);
  if (spec === undefined) throw contractError(`unknown _sync key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValue(spec, raw, verb, { strict: true });
}

function validatedMcpSync(verb: CapcliVerb, kind: TransportCommandSpec["kind"], rawSync: JcsValue | undefined): Record<string, JcsValue> {
  if (rawSync === undefined) return {};
  if (rawSync === null) throw contractError("_sync must not be null; omit it instead");
  if (!isJcsObject(rawSync)) throw contractError("_sync must be an object");
  const allowed = allowedSyncWireKeys(verb, kind);
  const sync: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(rawSync)) {
    if (raw === null) throw contractError(`_sync.${key} must not be null; omit it instead`);
    if (UNSUPPORTED_SYNC_KEYS.includes(key)) throw contractError(`unsupported _sync key ${JSON.stringify(key)}`);
    if (!allowed.includes(key))
      throw contractError(`unknown _sync key ${JSON.stringify(key)} for ${verb}${suggestionSuffix(key, allowed)}`);
    const syncKey = SYNC_WIRE_KEYS[key] ?? key;
    sync[syncKey] = validatedSyncValue(syncKey, raw);
  }
  return sync;
}

function validatedMcpArgs(verb: CapcliVerb, cmd: TransportCommandSpec, rawArgs: JcsObject): Record<string, JcsValue> {
  const allowed = new Set([...cmd.argKeys, "_sync"]);
  const positionalKeys = new Set(positionalKeysFor(verb));
  const args: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(rawArgs)) {
    if (!allowed.has(key)) {
      const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wireKey === key && spec.cliOnly !== true);
      if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cliFlag} is invalid for ${verb}`);
      throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowed])}`);
    }
    if (key === "_sync") continue;
    if (raw === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
    const spec = specForWireKey(verb, key);
    if (spec !== undefined && !positionalKeys.has(key)) {
      args[key] = validateCliFlagValue(spec, raw, verb, { strict: true });
      continue;
    }
    if (typeof raw !== "string" || raw.length === 0)
      throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
    args[key] = spec === undefined ? raw : validateCliFlagValue(spec, raw, verb, { strict: true });
  }
  return args;
}

function assertMcpHelpOnly(verb: CapcliVerb, rawArgs: JcsObject, sync: Record<string, JcsValue>): void {
  const extraArg = Object.keys(rawArgs).find((key) => key !== "help" && key !== "format" && key !== "_sync" && rawArgs[key] !== false);
  const extraSync = Object.keys(sync).find((key) => key !== "format" && key !== "budget" && key !== "after");
  const offender = extraArg ?? (extraSync !== undefined ? `_sync.${extraSync}` : undefined);
  if (offender !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format for ${verb}; remove ${offender}; page help with _sync.after and _sync.budget`,
    );
}

export function prepareMcpToolCallCore(cmd: TransportCommandSpec, rawArgs: JcsObject): PreparedMcpCall {
  const verb = resolveCommandSpec(cmd.name)?.verb;
  if (verb === undefined) throw contractError(`unknown tool ${JSON.stringify(cmd.name)}`);
  const sync = validatedMcpSync(verb, cmd.kind, rawArgs["_sync"]);
  const validated = validatedMcpArgs(verb, cmd, rawArgs);
  if (validated["help"] === true) assertMcpHelpOnly(verb, rawArgs, sync);
  const args: Record<string, JcsValue> = {};
  for (const [key, raw] of Object.entries(validated)) {
    const syncKey = SYNC_ARG_KEYS[key];
    if (syncKey === undefined) {
      args[key] = raw;
      continue;
    }
    const value = validatedSyncValue(syncKey, raw);
    const existing = sync[syncKey];
    if (existing !== undefined && canonicalizeJcs(existing) !== canonicalizeJcs(value))
      throw contractError(`conflicting ${key} argument and _sync.${key}; supply only one value`);
    sync[syncKey] = value;
  }
  const format = sync["format"] === "json" || sync["format"] === "human" ? sync["format"] : "compact";
  return { args, sync: { ...sync, format }, format };
}

export interface McpErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly trace_id?: string | undefined;
}

const RETRYABLE_CODES: readonly string[] = ["E_STALE_FENCE", "E_CAS_DRIFT", "E_IO_RATE_LIMIT", "E_TXN_TIMEOUT"];

export function mcpErrorPayloadCore(err: Error): McpErrorPayload {
  if (err instanceof CapcliDomainError) {
    return {
      code: err.diagnostic.code,
      message: err.diagnostic.remedy,
      retryable: err.diagnostic.retryable ?? RETRYABLE_CODES.includes(err.diagnostic.code),
    };
  }
  const rawCode = Object.getOwnPropertyDescriptor(err, "code")?.value;
  const code = typeof rawCode === "string" ? rawCode : undefined;
  const message = err.message;
  return { code: code ?? "E_CONTRACT_VIOLATION", message, retryable: false };
}
