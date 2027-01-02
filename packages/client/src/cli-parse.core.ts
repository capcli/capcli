import {
  BANNED_FLAGS,
  type BindAddr,
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  CapcliDomainError,
  type CapcliVerb,
  type CliCommandSpec,
  type CliFlagSpec,
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type OutputFormat,
  type Principal,
  TRANSPORT_HEADERS,
  acceptedFlagsForVerb,
  axisFlagFieldsCore,
  coerceCliFlagValueCore,
  contractError,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isOutputFormat,
  normalizeRpcAddrCore,
  parseBindAddr,
  resolveCommandSpec,
  resolveEffectiveTty,
  resolveEmitPositionals,
  specAppliesToVerb,
  suggestionSuffix,
  validateCliFlagValueCore,
  validateTransportArgs,
  validateUpTls,
  wireStr,
} from "@capcli/protocol";
import type { AxisFlags, TransportInvocationInput } from "@dyffr/contracts";
import type { ArgvAction, ClientInvocation, McpHttpAddr, RpcTlsFlagOptions } from "./client.types.js";

export interface ParseArgvOptions {
  readonly allow_missing_required?: boolean | undefined;
}

const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);
const beforeDashDash = (argv: readonly string[]): readonly string[] => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};
const validVerbs = (): readonly string[] => CLI_COMMAND_SPECS.map((cmd) => cmd.verb);
const GLOBAL_VALUE_FLAGS: readonly string[] = CLI_FLAG_SPECS.filter((spec) => spec.global_value === true).map((spec) => spec.cli_flag);

export function scanOutputFormat(argv: readonly string[]): OutputFormat | undefined {
  const formats: OutputFormat[] = [];
  const scanned = beforeDashDash(argv);
  for (let idx = 0; idx < scanned.length; idx++) {
    const token = scanned[idx] ?? "";
    const raw = token === "--format" ? scanned[idx + 1] : token.startsWith("--format=") ? token.slice("--format=".length) : undefined;
    if (raw !== undefined && isOutputFormat(raw)) formats.push(raw);
  }
  return formats.length > 1 && formats.includes("json") ? "json" : formats[0];
}

function rejectBannedFlags(argv: readonly string[]): void {
  const hit = beforeDashDash(argv).find((token) => BANNED_FLAGS.includes(flagNameOf(token)));
  if (hit !== undefined)
    throw createCapcliError({
      code: DiagCode.E_BANNED_FLAG,
      remedy: `banned flag ${flagNameOf(hit)}; banned flags: ${BANNED_FLAGS.join(", ")}`,
    });
}

const shortFlagHint = (name: string): string =>
  name === "-v" ? "; did you mean -V (--version)?" : name === "-H" ? "; did you mean -h (--help)?" : "";

function readFlagValue(
  argv: readonly string[],
  idx: number,
  name: string,
  kind: "boolean" | "value",
  style: "global" | "verb",
): { readonly val: string; readonly step: number } {
  const token = argv[idx] ?? "";
  const eq = token.indexOf("=");
  if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
  const next = argv[idx + 1];
  if (kind === "boolean") return next === "true" || next === "false" ? { val: next, step: 2 } : { val: "true", step: 1 };
  if (next === undefined || next.startsWith("--") || (style === "global" ? next.length === 0 : next === "--"))
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy:
        style === "global" ? `flag ${name} requires a value` : `flag ${name} requires a value; usage: ${name} <value> or ${name}=<value>`,
      culprit: "caller",
      next_command: `${name} <value>`,
    });
  return { val: next, step: 2 };
}

function parseBind(flag: "--webhook-addr" | "--mcp-addr", raw: string): McpHttpAddr {
  const hint = `expected host:port with port 0..65535 (0 = ephemeral) for ${flag}; no scheme, path, query, fragment, or credentials`;
  if (!/^([^/:\s?#]+:\d+|:\d+|\[[^\]]+\]:\d+)$/.test(raw)) throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  let parsed: BindAddr;
  try {
    parsed = parseBindAddr(raw, { allow_zero_port: true });
  } catch {
    throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  }
  if (parsed.path !== "/") throw contractError(`invalid ${flag} ${JSON.stringify(raw)}; ${hint}`);
  return { hostname: parsed.hostname, port: parsed.port };
}

export function normalizeBindAddr(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
  const parsed = parseBind(flag, raw);
  return `${parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname}:${parsed.port}`;
}

export function parseMcpHttpAddr(raw_addr: string): McpHttpAddr {
  return parseBind("--mcp-addr", raw_addr);
}

export function rpcTlsOptionsFromWire(wire: Readonly<Record<string, JcsValue>>): RpcTlsFlagOptions | undefined {
  const cert = wireStr(wire, "rpc_tls_cert");
  const key = wireStr(wire, "rpc_tls_key");
  const ca = wireStr(wire, "rpc_tls_ca");
  const allow_plaintext_nonloopback = wire["rpc_allow_plaintext_nonloopback"] === true ? true : undefined;
  if (cert === undefined && key === undefined && ca === undefined && allow_plaintext_nonloopback === undefined) return undefined;
  return { cert, key, ca, allow_plaintext_nonloopback };
}

export function isAgentHarnessEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(env).some((key) => {
    const val = env[key];
    return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
  });
}

export function resolveSessionId(explicit: string | undefined, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const candidate = explicit !== undefined && explicit.length > 0 ? explicit : env["CAPCLI_SESSION"];
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
      culprit: "caller",
      measured: candidate.length,
      ceiling: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    });
  if (!/^[A-Za-z0-9._:@/-]+$/.test(candidate))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "session id contains disallowed characters",
      culprit: "caller",
    });
  return candidate;
}

export function resolveClientTty(
  is_tty: boolean,
  env: Readonly<Record<string, string | undefined>>,
  principal: Principal = "human",
): boolean {
  const set = (key: string): boolean => env[key] !== undefined && env[key] !== "";
  return resolveEffectiveTty({
    is_tty,
    principal,
    ci: set("CI"),
    no_color: set("NO_COLOR"),
    dumb_term: env["TERM"] === "dumb",
    agent_harness: isAgentHarnessEnv(env),
  });
}

interface GlobalScan {
  readonly help: boolean | undefined;
  readonly version: boolean;
  readonly format: OutputFormat | undefined;
  readonly rest: readonly string[];
}

function validateGlobalFlagValue(name: string, raw: string): void {
  const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cli_flag === name);
  if (spec === undefined) return;
  try {
    validateCliFlagValueCore(spec, raw);
  } catch (err) {
    if (err instanceof CapcliDomainError) throw contractError(err.diagnostic.remedy, "capcli --help");
    throw err;
  }
}

function scanGlobalTokens(argv: readonly string[]): GlobalScan {
  let help: boolean | undefined;
  let version = false;
  let format: OutputFormat | undefined;
  const rest: string[] = [];
  const seen = new Set<string>();
  const claim = (name: string): void => {
    if (seen.has(name)) throw contractError(`repeated flag ${name}; supply it once`, "capcli --help");
    seen.add(name);
  };
  for (let idx = 0; idx < argv.length; idx++) {
    const token = argv[idx] ?? "";
    const name = flagNameOf(token);
    if (name === "--help" || token === "-h") {
      claim("--help");
      const { val, step } = readFlagValue(argv, idx, "--help", "boolean", "global");
      validateGlobalFlagValue("--help", val);
      help = val === "true";
      idx += step - 1;
    } else if (token === "--version" || token === "-V") {
      claim("--version");
      version = true;
    } else if (GLOBAL_VALUE_FLAGS.includes(name)) {
      claim(name);
      const { val, step } = readFlagValue(argv, idx, name, "value", "global");
      if (name === "--format") {
        validateGlobalFlagValue(name, val);
        if (isOutputFormat(val)) format = val;
      }
      idx += step - 1;
    } else rest.push(token);
  }
  return { help, version, format, rest };
}

const unknownVerbError = (verbToken: string, usage: string): CapcliDomainError =>
  contractError(
    `unknown verb ${JSON.stringify(verbToken)}${suggestionSuffix(verbToken, validVerbs())}; valid verbs: ${validVerbs().join(", ")}`,
    usage,
  );

function parseHelpVerb(argv: readonly string[]): ArgvAction {
  const scan = scanGlobalTokens(argv.slice(1));
  if (scan.version) throw contractError("--version cannot combine with help", "capcli --version");
  const extraFlag = scan.rest.find((token) => token.startsWith("-"));
  if (extraFlag !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format; remove ${extraFlag}`,
      "capcli help [<verb>] [--format <compact|json|human>]",
    );
  if (scan.rest.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(scan.rest[1])} for help`, "capcli help [<verb>]");
  const verbToken = scan.rest[0];
  if (verbToken === undefined) return { kind: "help", format: scan.format };
  const spec = resolveCommandSpec(verbToken);
  if (spec === undefined) throw unknownVerbError(verbToken, "capcli help [<verb>]");
  return { kind: "help", verb: spec.verb, format: scan.format };
}

function parseScannedMeta(scan: GlobalScan): ArgvAction {
  if (scan.help === true && scan.version) throw contractError("cannot supply both --help and --version", "capcli --help");
  if (scan.version && scan.rest.length > 0)
    throw contractError(
      `--version takes no verb or other flags besides --format; remove ${scan.rest[0]}`,
      "capcli --version [--format <compact|json|human>]",
    );
  if (scan.help === true && scan.rest.length > 0) {
    const first = scan.rest[0] ?? "";
    if (!first.startsWith("-") && resolveCommandSpec(first) === undefined) throw unknownVerbError(first, "capcli --help");
    if (!first.startsWith("-") && scan.rest.length === 1)
      return { kind: "help", verb: resolveCommandSpec(first)?.verb, format: scan.format };
    throw contractError(
      `--help must be the only action flag besides --format; remove ${first}`,
      "capcli --help [--format <compact|json|human>]",
    );
  }
  if (scan.help === true) return { kind: "help", format: scan.format };
  if (scan.version) return { kind: "version", format: scan.format };
  const first = scan.rest[0];
  if (first === undefined || first.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "missing <verb>; usage: capcli <verb> [args] [flags]",
      culprit: "caller",
      next_command: "capcli --help",
    });
  if (!first.startsWith("-")) throw unknownVerbError(first, "capcli --help");
  const laterVerb = scan.rest.find((token) => resolveCommandSpec(token) !== undefined);
  const flagName = flagNameOf(first);
  if (laterVerb !== undefined && CLI_FLAG_SPECS.some((spec) => spec.cli_flag === flagName))
    throw contractError(
      `flag ${first} must come after the verb; only --format and --state-dir may precede it; usage: capcli ${laterVerb} ${first}`,
      `capcli ${laterVerb} --help`,
    );
  throw contractError(
    `unknown flag ${flagName}${shortFlagHint(flagName) || suggestionSuffix(flagName, ["--help", "--version", "--format", "--state-dir"])}`,
    "capcli --help",
  );
}

function normalizeGlobalPrefix(argv: readonly string[]): readonly string[] | undefined {
  let idx = 0;
  for (;;) {
    const token = argv[idx] ?? "";
    const name = flagNameOf(token);
    if (token === "-h" || name === "--help") idx += 1;
    else if (GLOBAL_VALUE_FLAGS.includes(name)) {
      const next = argv[idx + 1];
      idx += !token.includes("=") && next !== undefined && !next.startsWith("--") ? 2 : 1;
    } else break;
  }
  if (idx === 0 || resolveCommandSpec(argv[idx]) === undefined) return undefined;
  return [argv[idx] ?? "", ...argv.slice(0, idx), ...argv.slice(idx + 1)];
}

const ADDR_NORMALIZERS: Readonly<Record<string, (value: string) => string>> = {
  "--rpc-addr": (value) => normalizeRpcAddrCore(value, { allow_https: true }),
  "--webhook-addr": (value) => normalizeBindAddr("--webhook-addr", value),
  "--mcp-addr": (value) => normalizeBindAddr("--mcp-addr", value),
};

function throwUnknownFlag(verb: CapcliVerb, name: string): never {
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.cli_flag === name);
  if (elsewhere !== undefined) {
    const validOn = elsewhere.verbs === "universal" ? (elsewhere.universal_verbs?.join(", ") ?? "all verbs") : elsewhere.verbs.join(", ");
    throw contractError(`flag ${name} is invalid for ${verb}; valid on: ${validOn}`, `capcli ${verb} --help`);
  }
  throw contractError(
    `unknown flag ${name}${suggestionSuffix(name, [...acceptedFlagsForVerb(verb), "--version"])}`,
    `capcli ${verb} --help`,
  );
}

interface VerbAcc {
  readonly positional: string[];
  readonly wire: Record<string, JcsValue>;
  readonly headers: Record<string, string>;
  readonly seen: Set<string>;
  format: OutputFormat | undefined;
  permit_token: string | undefined;
  raw_only: boolean;
}

function flagSpecFor(verb: CapcliVerb, name: string): CliFlagSpec {
  const spec: CliFlagSpec | undefined = CLI_FLAG_SPECS.find(
    (candidate) => candidate.wire_only !== true && candidate.cli_flag === name && specAppliesToVerb(candidate, verb),
  );
  if (spec === undefined) throwUnknownFlag(verb, name);
  return spec;
}

function applyFlag(verb: CapcliVerb, name: string, rawVal: string, acc: VerbAcc): void {
  const spec = flagSpecFor(verb, name);
  if (acc.seen.has(name)) throw contractError(`repeated flag ${name}; supply it once`, `capcli ${verb} --help`);
  acc.seen.add(name);
  const validated = validateCliFlagValueCore(spec, rawVal, verb);
  const val = isArrayOf(validated) ? validated.join(",") : String(validated);
  const normalized = ADDR_NORMALIZERS[spec.cli_flag]?.(val) ?? val;
  acc.wire[spec.wire_key] = normalized === val ? validated : (coerceCliFlagValueCore(spec, normalized) ?? normalized);
  if (spec.cli_flag === "--format" && isOutputFormat(normalized)) acc.format = normalized;
  if (spec.cli_flag === "--permit") acc.permit_token = normalized;
  if (spec.cli_flag === "--format") acc.headers[TRANSPORT_HEADERS.EXPLICIT_FORMAT] = "1";
  else if (spec.header_key !== undefined) acc.headers[spec.header_key] = normalized;
}

function foldVerbTokens(argv: readonly string[], verb: CapcliVerb): VerbAcc {
  const acc: VerbAcc = {
    positional: [],
    wire: {},
    headers: {},
    seen: new Set(),
    format: undefined,
    permit_token: undefined,
    raw_only: false,
  };
  for (let idx = 1; idx < argv.length; ) {
    const token = argv[idx];
    if (token === undefined) break;
    if (!acc.raw_only && token === "--") {
      acc.raw_only = true;
      idx += 1;
    } else if (acc.raw_only || token === "-" || !token.startsWith("-") || /^-\d/.test(token)) {
      acc.positional.push(token);
      idx += 1;
    } else if (token === "-h") {
      applyFlag(verb, "--help", "true", acc);
      idx += 1;
    } else if (!token.startsWith("--")) {
      throw contractError(
        `unknown flag ${token}${shortFlagHint(token) || suggestionSuffix(token, ["--help", "--version"])}`,
        `capcli ${verb} --help`,
      );
    } else {
      const name = flagNameOf(token);
      const spec = flagSpecFor(verb, name);
      const { val, step } = readFlagValue(argv, idx, name, spec.kind === "boolean" ? "boolean" : "value", "verb");
      applyFlag(verb, name, val, acc);
      idx += step;
    }
  }
  return acc;
}

const SYNC_WIRE_KEYS: readonly string[] = ["format", "since", "have", "repair", "fields", "budget", "after"];

const LOCAL_BIND_KEYS: Readonly<Partial<Record<CapcliVerb, readonly string[]>>> = {
  init: ["rpc_addr"],
  up: ["rpc_addr", "webhook_addr"],
  mcp: ["mcp_addr"],
};

const cliOnlyKeysOf = (verb: CapcliVerb): Set<string> =>
  new Set([
    ...CLI_FLAG_SPECS.filter((spec) => spec.cli_only === true && specAppliesToVerb(spec, verb)).map((spec) => spec.wire_key),
    ...(LOCAL_BIND_KEYS[verb] ?? []),
  ]);

export function axisFlagsOfWireCore(wire: JcsObject, format?: OutputFormat): AxisFlags {
  const axis = axisFlagFieldsCore(wire);
  return {
    ...(axis.format !== undefined ? { format: axis.format } : format !== undefined ? { format } : {}),
    ...(axis.since !== undefined ? { since: axis.since } : {}),
    ...(axis.have !== undefined ? { have: axis.have } : {}),
    ...(axis.repair !== undefined ? { repair: axis.repair } : {}),
    ...(axis.fields !== undefined ? { fields: axis.fields } : {}),
    ...(axis.budget !== undefined ? { budget: axis.budget } : {}),
    ...(axis.after !== undefined ? { after: axis.after } : {}),
    ...(axis.if_state !== undefined ? { ifState: axis.if_state } : {}),
  };
}

export function wireSyncOfAxisCore(axis: AxisFlags): Record<string, JcsValue> {
  const wire: Record<string, JcsValue> = {};
  if (axis.format !== undefined) wire["format"] = axis.format;
  if (axis.since !== undefined) wire["since"] = axis.since;
  if (axis.have !== undefined) wire["have"] = axis.have;
  if (axis.repair !== undefined) wire["repair"] = axis.repair;
  if (axis.fields !== undefined) wire["fields"] = [...axis.fields];
  if (axis.budget !== undefined) wire["budget"] = axis.budget;
  if (axis.after !== undefined) wire["after"] = axis.after;
  if (axis.ifState !== undefined) wire["if_state"] = axis.ifState;
  return wire;
}

export function transportInputOf(
  verb: CapcliVerb,
  wire_args: Readonly<Record<string, JcsValue>>,
  headers: Readonly<Record<string, string>>,
  format: OutputFormat | undefined,
): TransportInvocationInput {
  const excluded = new Set<string>([...SYNC_WIRE_KEYS, "permit", ...cliOnlyKeysOf(verb)]);
  for (const spec of CLI_FLAG_SPECS) {
    if (spec.header_key !== undefined && specAppliesToVerb(spec, verb)) excluded.add(spec.wire_key);
  }
  const args: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(wire_args)) {
    if (!excluded.has(key)) args[key] = value;
  }
  return {
    command: verb,
    args,
    sync: axisFlagsOfWireCore(wire_args, format),
    traceId: "",
    headers,
  };
}

export function cliArgsOf(verb: CapcliVerb, wire_args: Readonly<Record<string, JcsValue>>): Readonly<Record<string, JcsValue>> {
  const cliOnlyKeys = cliOnlyKeysOf(verb);
  const cli_args: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(wire_args)) {
    if (cliOnlyKeys.has(key)) cli_args[key] = value;
  }
  return cli_args;
}

export function invocationWithTransportArg(invocation: ClientInvocation, key: string, value: JcsValue): ClientInvocation {
  return { ...invocation, transport: { ...invocation.transport, args: { ...invocation.transport.args, [key]: value } } };
}

function validateVerbArgs(verb: CapcliVerb, wire: JcsObject, headers: Readonly<Record<string, string>>, lenient: boolean): void {
  if (verb === "up") validateUpTls(wire);
  const cliOnlyKeys = cliOnlyKeysOf(verb);
  const args: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(wire)) {
    if (!cliOnlyKeys.has(key)) args[key] = value;
  }
  try {
    validateTransportArgs(verb, { args, headers });
  } catch (err) {
    if (!lenient || !(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_NEEDS_INPUT) throw err;
  }
}

export function validateInvocation(invocation: ClientInvocation): void {
  const { transport } = invocation;
  if (invocation.verb === "up") validateUpTls({ ...transport.args, ...invocation.cli_args });
  const sync: Record<string, JcsValue> = wireSyncOfAxisCore(transport.sync);
  validateTransportArgs(invocation.verb, { args: transport.args, headers: transport.headers, sync });
}

function resolveVerbSpec(verbToken: string | undefined): CliCommandSpec {
  const cmdSpec = resolveCommandSpec(verbToken);
  if (cmdSpec !== undefined) return cmdSpec;
  if (verbToken === undefined || verbToken.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <verb>; usage: capcli <verb> [args] [flags]; valid verbs: ${validVerbs().join(", ")}`,
      culprit: "caller",
      next_command: "capcli --help",
    });
  if (verbToken.startsWith("-"))
    throw contractError(
      `unknown flag ${verbToken}${shortFlagHint(verbToken) || suggestionSuffix(verbToken, ["--help", "--version", "--format", "--state-dir"])}`,
      "capcli --help",
    );
  throw unknownVerbError(verbToken, "capcli --help");
}

interface ParsedVerbInvocation {
  readonly invocation: ClientInvocation;
  readonly wire_args: Readonly<Record<string, JcsValue>>;
  readonly format: OutputFormat | undefined;
}

function parseVerbInvocation(argv: readonly string[], opts: ParseArgvOptions): ParsedVerbInvocation {
  const cmdSpec = resolveVerbSpec(argv[0]);
  const acc = foldVerbTokens(argv, cmdSpec.verb);
  const [p0, p1, ...restPos] = acc.positional;
  const rawPositional =
    cmdSpec.verb === "permit" && p0 === "secret" && (p1 === "set" || p1 === "reload")
      ? [`secret-${p1}`, ...restPos]
      : cmdSpec.verb === "data" && p0 === "blob" && (p1 === "put" || p1 === "get")
        ? [`blob-${p1}`, ...restPos]
        : acc.positional;
  const positional = resolveEmitPositionals(rawPositional, acc.wire);
  const openKeys = cmdSpec.positional_keys.filter((k) => acc.wire[k] === undefined);
  const wire_args: Record<string, JcsValue> = {
    ...acc.wire,
    ...fromEntries(positional.slice(0, openKeys.length).map((value, idx) => [openKeys[idx] ?? "", value] as const)),
  };
  const maxPositional =
    cmdSpec.verb === "inspect" || cmdSpec.verb === "verify" || cmdSpec.verb === "apply" ? 1 : cmdSpec.positional_keys.length;
  if (positional.length > maxPositional)
    throw contractError(
      `unexpected positional argument ${JSON.stringify(positional[maxPositional])} for ${cmdSpec.verb}`,
      `capcli ${cmdSpec.verb} --help`,
    );
  if (cmdSpec.verb === "emit" && acc.wire["target"] !== undefined && positional.length > 1)
    throw contractError(`unexpected positional argument ${JSON.stringify(positional[1])} for emit`, "capcli emit <target> [payload-json]");
  validateVerbArgs(cmdSpec.verb, wire_args, acc.headers, opts.allow_missing_required === true);
  return {
    invocation: {
      verb: cmdSpec.verb,
      transport: transportInputOf(cmdSpec.verb, wire_args, acc.headers, acc.format),
      cli_args: cliArgsOf(cmdSpec.verb, wire_args),
      permit_token: acc.permit_token,
    },
    wire_args,
    format: acc.format,
  };
}

export function parseArgv(argv: readonly string[], opts: ParseArgvOptions = {}): ArgvAction {
  rejectBannedFlags(argv);
  if (argv.length === 0) return { kind: "help" };
  if (argv[0] === "help") return parseHelpVerb(argv);
  let verbArgv: readonly string[] | undefined;
  if (resolveCommandSpec(argv[0]) !== undefined) {
    if (beforeDashDash(argv).some((token) => token === "--version" || token === "-V"))
      throw contractError("--version takes no verb; usage: capcli --version [--format <compact|json|human>]", "capcli --version");
    verbArgv = argv;
  } else verbArgv = normalizeGlobalPrefix(argv);
  if (verbArgv === undefined) return parseScannedMeta(scanGlobalTokens(argv));
  const parsed = parseVerbInvocation(verbArgv, opts);
  if (parsed.wire_args["help"] === true)
    return {
      kind: "help",
      verb: parsed.invocation.verb,
      format: parsed.format,
      budget: typeof parsed.wire_args["budget"] === "number" ? parsed.wire_args["budget"] : undefined,
      after: typeof parsed.wire_args["after"] === "string" ? parsed.wire_args["after"] : undefined,
    };
  return { kind: "run", invocation: parsed.invocation };
}
