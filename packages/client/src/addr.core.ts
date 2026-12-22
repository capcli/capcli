import {
  type CapcliVerb,
  createCapcliError,
  didYouMeanCore,
  findCliFlagSpec,
  parseBindAddrCore,
  suggestionSuffixCore,
  universalFlagAllowedCore,
  validateCliFlagValue,
} from "@capcli/protocol";

export const MAX_BUDGET_TOKENS: number = findCliFlagSpec("query", "--budget")?.max ?? 0;
export const MAX_TURN_BUDGET: number = findCliFlagSpec("permit", "--turn-budget")?.max ?? 0;
export const MAX_LIMIT_ROWS: number = findCliFlagSpec("inspect", "--limit")?.max ?? 0;

export const didYouMean = (input: string, candidates: readonly string[]): string | undefined => didYouMeanCore(input, candidates);
export const suggestionSuffix = (input: string, candidates: readonly string[]): string => suggestionSuffixCore(input, candidates);
export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => universalFlagAllowedCore(flag, verb);

const RPC_ADDR_HINT =
  "expected host:port[/path], http://host:port[/path], https://host:port[/path], unix://<socket-path>, or <dir>/<name>.sock; port 1..65535; no query, fragment, or credentials";

const bindAddrHint = (flag: "--webhook-addr" | "--mcp-addr"): string =>
  `expected host:port with port 0..65535 (0 = ephemeral) for ${flag}; no scheme, path, query, fragment, or credentials`;

function parseHostPort(
  flag: string,
  raw: string,
  allowZeroPort: boolean,
  hint: string,
): { readonly hostname: string; readonly port: number; readonly path: string } {
  try {
    return parseBindAddrCore(raw, { allowZeroPort });
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`, "caller");
  }
}

const formatHost = (hostname: string): string => (hostname.includes(":") ? `[${hostname}]` : hostname);

const hasQueryOrFragment = (raw: string): boolean => raw.includes("?") || raw.includes("#");

const isBareSocketPath = (raw: string): boolean =>
  raw.length <= 107 && !/[\s\0?#]/.test(raw) && !raw.startsWith("//") && !raw.includes("://") && /^.+\/[^/]+\.sock$/.test(raw);

const isUnixSocketPath = (path: string): boolean =>
  path.length > 0 &&
  path.length <= 107 &&
  !/[\s\0?#]/.test(path) &&
  !path.startsWith("//") &&
  (path.startsWith("/") || isBareSocketPath(path));

const invalidRpcAddr = (raw: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", `invalid --rpc-addr ${JSON.stringify(raw)}; ${RPC_ADDR_HINT}`, "caller");

function unsupportedSshAddrError(raw: string): Error {
  return createCapcliError(
    "E_CONTRACT_VIOLATION",
    `unsupported ssh:// rpc endpoint ${JSON.stringify(raw)}; ssh transport is not supported; use unix://<socket-path>, <dir>/<name>.sock, host:port[/path], http://host:port[/path], or https://host:port[/path]`,
    "caller",
  );
}

function normalizeHttpsRpcAddr(raw: string, verb: "init" | "up"): string {
  if (verb === "up")
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      "invalid --rpc-addr https://... for up without --rpc-tls-cert/--rpc-tls-key; supply TLS material or bind http/unix",
      "caller",
    );
  const parsed = parseHostPort("--rpc-addr", raw.replace("https://", "http://"), false, RPC_ADDR_HINT);
  return `https://${formatHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
}

const isHostPortAddr = (raw: string): boolean =>
  raw.startsWith("http://") ||
  /^[^/:\s?#]+:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^:\d+(\/[^\s?#]*)?$/.test(raw) ||
  /^\[[^\]]+\]:\d+(\/[^\s?#]*)?$/.test(raw);

export function normalizeRpcAddr(raw: string, verb: "init" | "up"): string {
  if (raw.startsWith("ssh://")) throw unsupportedSshAddrError(raw);
  if (hasQueryOrFragment(raw) || /[\s\0]/.test(raw)) throw invalidRpcAddr(raw);
  if (raw.startsWith("unix://")) {
    const path = raw.slice("unix://".length);
    if (!isUnixSocketPath(path)) throw invalidRpcAddr(raw);
    return raw;
  }
  if (raw.startsWith("https://")) return normalizeHttpsRpcAddr(raw, verb);
  if (isHostPortAddr(raw)) {
    const parsed = parseHostPort("--rpc-addr", raw, false, RPC_ADDR_HINT);
    return `http://${formatHost(parsed.hostname)}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
  }
  if (isBareSocketPath(raw)) return raw;
  throw invalidRpcAddr(raw);
}

export function normalizeBindAddr(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
  const hint = bindAddrHint(flag);
  const invalid = (): Error => createCapcliError("E_CONTRACT_VIOLATION", `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`, "caller");
  if (!/^([^/:\s?#]+:\d+|:\d+|\[[^\]]+\]:\d+)$/.test(raw)) throw invalid();
  const parsed = parseHostPort(flag, raw, true, hint);
  if (parsed.path !== "/") throw invalid();
  return `${formatHost(parsed.hostname)}:${parsed.port}`;
}

export function assertMirrorUri(raw: string): string {
  const spec = findCliFlagSpec("init", "--mirror");
  if (spec === undefined || raw.length === 0)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid --mirror ${JSON.stringify(raw)}; expected s3://<bucket>[/<prefix>] or none`,
      "caller",
    );
  const validated = validateCliFlagValue(spec, raw);
  return typeof validated === "string" ? validated : raw;
}
