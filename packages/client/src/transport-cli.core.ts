import {
  type AxisFlags,
  DyffrDomainError,
  type JsonObject,
  type JsonSchemaProperty,
  type JsonValue,
  type TransportApp,
  type TransportCommandSpec,
  isJsonObject,
  jsonValuesEqual,
  parseDurationMs,
  parseJsonValue,
  validateAxisRequest,
} from "@dyffr/contracts";

export interface CliChannelOptions {
  readonly progressFd?: number | undefined;
  readonly traceParent?: string | undefined;
}

export class CliFlagError extends DyffrDomainError {
  public constructor(code: string, message: string, hint?: string) {
    super("CliFlagError", code, message, { details: { hint } });
  }
}

interface ParsedCliInvocation {
  readonly command: TransportCommandSpec;
  readonly args: JsonObject;
  readonly sync: AxisFlags;
}

export interface ServeCliOptions {
  readonly argv?: readonly string[] | undefined;
  readonly isTty?: boolean | undefined;
  readonly authHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly traceParent?: string | undefined;
}

type SyncAcc = { -readonly [K in keyof AxisFlags]: AxisFlags[K] };

interface ParseState {
  readonly command: TransportCommandSpec;
  readonly sync: SyncAcc;
  readonly args: Readonly<Record<string, JsonValue>>;
}

const flagError = (message: string): CliFlagError => new CliFlagError("INVALID_FLAG", message);

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw flagError(`${flagName} requires positive integer`);
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) throw flagError(`${flagName} exceeds safe integer range`);
  return val;
}

const toKebabCase = (name: string): string => name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

function readNextValue(
  argv: readonly string[],
  idx: number,
  flag: string,
  inlineVal: string | undefined,
): { readonly val: string; readonly step: number } {
  if (inlineVal !== undefined) return { val: inlineVal, step: 0 };
  const next = argv[idx + 1];
  if (next === undefined) throw flagError(`Flag "${flag}" requires a value`);
  return { val: next, step: 1 };
}

function coerceScalarArg(prop: JsonSchemaProperty, raw: string, flagName: string): JsonValue {
  if (prop.type === "integer") {
    if (!/^-?[0-9]+$/.test(raw)) throw flagError(`Flag "${flagName}" expects integer`);
    return Number(raw);
  }
  if (prop.type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw flagError(`Flag "${flagName}" expects number`);
    return n;
  }
  if (prop.type === "boolean") {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    throw flagError(`Flag "${flagName}" expects boolean`);
  }
  return raw;
}

function coerceSchemaArg(prop: JsonSchemaProperty, raw: string, flagName: string): JsonValue {
  let value: JsonValue;
  if (prop.type === "array") {
    value = raw.length === 0 ? [] : raw.split(",");
  } else if (prop.type === "object") {
    const parsed = parseJsonValue(raw);
    if (parsed === null || !isJsonObject(parsed)) throw flagError(`Flag "${flagName}" expects JSON object`);
    value = parsed;
  } else {
    value = coerceScalarArg(prop, raw, flagName);
  }
  if (prop.enum !== undefined && !prop.enum.some((opt) => jsonValuesEqual(opt, value))) {
    throw flagError(`Flag "${flagName}" must be one of: ${prop.enum.map(String).join(", ")}`);
  }
  return value;
}

type AxisPatch = (val: string) => Partial<SyncAcc>;

const AXIS_PATCHES: Readonly<Record<string, AxisPatch>> = {
  since: (val) => ({ since: val }),
  have: (val) => {
    if (!/^[^:\s]+:(0|[1-9][0-9]*)$/.test(val)) throw flagError(`Invalid --have attestation "${val}"`);
    return { have: val };
  },
  repair: (val) => ({ repair: val }),
  fields: (val) => {
    const list = val.split(",").filter((s) => s.length > 0);
    if (list.length === 0) throw flagError("--fields requires at least one field");
    return { fields: list };
  },
  budget: (val) => ({ budget: parsePositiveInt(val, "--budget") }),
  after: (val) => ({ after: val }),
  format: (val) => {
    if (val !== "compact" && val !== "json" && val !== "human") throw flagError(`Invalid format "${val}"`);
    return { format: val };
  },
  "if-state": (val) => ({ ifState: val }),
  "op-id": (val) => ({ opId: val }),
  until: (val) => ({ until: val }),
  timeout: (val) => {
    const ms = parseDurationMs(val);
    if (ms === null) throw flagError(`Invalid duration "${val}"`);
    return { timeoutMs: ms };
  },
  "progress-fd": (val) => ({ progressFd: parsePositiveInt(val, "--progress-fd") }),
};

interface TokenResult {
  readonly state: ParseState;
  readonly step: number;
}

function applyAxisFlag(
  name: string,
  argv: readonly string[],
  idx: number,
  inlineVal: string | undefined,
  state: ParseState,
): TokenResult | null {
  if (name === "plan") return { state: { ...state, sync: { ...state.sync, plan: true } }, step: 0 };
  if (name === "allow-racy-cas") return { state: { ...state, sync: { ...state.sync, allowRacyCas: true } }, step: 0 };
  const patch = AXIS_PATCHES[name];
  if (patch === undefined) return null;
  const { val, step } = readNextValue(argv, idx, `--${name}`, inlineVal);
  return { state: { ...state, sync: { ...state.sync, ...patch(val) } }, step };
}

function findArgKey(cmd: TransportCommandSpec, flagName: string): string | null {
  for (const key of cmd.argKeys) {
    if (key === flagName || toKebabCase(key) === flagName) return key;
  }
  return null;
}

function consumeFlagToken(
  argv: readonly string[],
  idx: number,
  flagName: string,
  inlineVal: string | undefined,
  state: ParseState,
): TokenResult {
  const axisRes = applyAxisFlag(flagName, argv, idx, inlineVal, state);
  if (axisRes !== null) return axisRes;
  const argKey = findArgKey(state.command, flagName);
  if (argKey === null) throw new CliFlagError("UNKNOWN_FLAG", `Unknown flag "--${flagName}"`);
  const prop = state.command.inputSchema.properties[argKey] ?? {};
  if (prop.type === "boolean" && inlineVal === undefined && (argv[idx + 1] === undefined || argv[idx + 1]?.startsWith("--"))) {
    return { state: { ...state, args: { ...state.args, [argKey]: true } }, step: 0 };
  }
  const { val, step } = readNextValue(argv, idx, `--${flagName}`, inlineVal);
  return { state: { ...state, args: { ...state.args, [argKey]: coerceSchemaArg(prop, val, `--${flagName}`) } }, step };
}

function consumeArgvTokens(argv: readonly string[], initial: ParseState): ParseState {
  let state = initial;
  for (let i = 1; i < argv.length; i++) {
    const rawTok = argv[i];
    if (rawTok === undefined || !rawTok.startsWith("--")) {
      throw flagError(`Unexpected positional argument "${rawTok ?? ""}"`);
    }
    const eqIdx = rawTok.indexOf("=");
    const flagName = eqIdx === -1 ? rawTok.slice(2) : rawTok.slice(2, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : rawTok.slice(eqIdx + 1);
    const result = consumeFlagToken(argv, i, flagName, inlineVal, state);
    state = result.state;
    i += result.step;
  }
  return state;
}

function assertParsedInvocation(app: TransportApp, command: TransportCommandSpec, state: ParseState): void {
  const axisErr = validateAxisRequest(app.capabilities, command.kind, state.sync);
  if (axisErr !== null) throw new CliFlagError(axisErr.code, axisErr.message);
  for (const req of command.inputSchema.required ?? []) {
    if (!Object.hasOwn(state.args, req)) throw flagError(`Missing required flag "--${toKebabCase(req)}"`);
  }
}

export function parseCliArgs(app: TransportApp, argv: readonly string[], isTty: boolean): ParsedCliInvocation {
  const cmdName = argv[0];
  if (cmdName === undefined || cmdName.startsWith("-")) {
    throw flagError(`Unknown or missing command for app "${app.name}"`);
  }
  const command = app.commands.find((c) => c.name === cmdName);
  if (command === undefined) throw new CliFlagError("UNKNOWN_COMMAND", `Unknown command "${cmdName}"`);
  const state = consumeArgvTokens(argv, { command, sync: { format: isTty ? "human" : "compact" }, args: {} });
  assertParsedInvocation(app, command, state);
  return { command, args: state.args, sync: state.sync };
}

const formatCell = (value: JsonValue | undefined): string => {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return JSON.stringify(value);
};

function collectColumns(entities: readonly JsonObject[], explicit?: readonly string[]): readonly string[] {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const cols: string[] = [];
  for (const entity of entities) {
    for (const key of Object.keys(entity)) {
      if (!cols.includes(key)) cols.push(key);
    }
  }
  return cols;
}

export function renderHumanTable(entities: readonly JsonObject[], columns?: readonly string[], terminalWidth?: number): string {
  if (entities.length === 0) return "(empty)";
  const cols = collectColumns(entities, columns);
  const maxColWidth = Math.max(12, Math.floor(((terminalWidth ?? 100) - cols.length * 2) / cols.length));
  const truncate = (s: string): string => (s.length > maxColWidth ? `${s.slice(0, maxColWidth - 1)}…` : s);
  const widths = cols.map((col) => entities.reduce((maxW, entity) => Math.max(maxW, truncate(formatCell(entity[col])).length), col.length));
  const header = `\u001b[1;36m ${cols.map((col, idx) => col.toUpperCase().padEnd(widths[idx] ?? col.length)).join("  ")}\u001b[0m`;
  const rows = entities.map(
    (entity) => ` ${cols.map((col, idx) => truncate(formatCell(entity[col])).padEnd(widths[idx] ?? col.length)).join("  ")}`,
  );
  return [header, ...rows].join("\n");
}
