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

const ADDR_HINT = "expected host:port, http://host:port[/path], unix://<socket-path>, or <dir>/<name>.sock";

function parseHostPort(
  flag: string,
  raw: string,
  allowZeroPort: boolean,
): { readonly hostname: string; readonly port: number; readonly path: string } {
  try {
    return parseBindAddrCore(raw, { allowZeroPort });
  } catch {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid ${flag} ${JSON.stringify(raw)}; ${ADDR_HINT}; port ${allowZeroPort ? "0..65535 (0 = ephemeral)" : "1..65535"}`,
      "caller",
    );
  }
}

const isSocketPath = (raw: string): boolean =>
  !/[\s\0]/.test(raw) && raw.length <= 107 && (raw.includes("/") || raw.endsWith(".sock")) && !raw.includes("://");

const invalidRpcAddr = (raw: string): Error =>
  createCapcliError("E_CONTRACT_VIOLATION", `invalid --rpc-addr ${JSON.stringify(raw)}; ${ADDR_HINT}`, "caller");

function normalizeHttpsRpcAddr(raw: string, verb: "init" | "up"): string {
  if (verb === "up")
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      "invalid --rpc-addr https://... for up; daemon binds http or unix socket, terminate TLS externally",
      "caller",
    );
  const parsed = parseHostPort("--rpc-addr", raw.replace("https://", "http://"), false);
  return `https://${parsed.hostname}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
}

const isHostPortAddr = (raw: string): boolean =>
  raw.startsWith("http://") || /^[^/:\s]+:\d+(\/\S*)?$/.test(raw) || /^:\d+$/.test(raw) || /^\[[^\]]+\]:\d+/.test(raw);

export function normalizeRpcAddr(raw: string, verb: "init" | "up"): string {
  if (raw.startsWith("unix://")) {
    const path = raw.slice("unix://".length);
    if (path.length === 0 || /[\s\0]/.test(path) || path.length > 107) throw invalidRpcAddr(raw);
    return raw;
  }
  if (raw.startsWith("https://")) return normalizeHttpsRpcAddr(raw, verb);
  if (isHostPortAddr(raw)) {
    const parsed = parseHostPort("--rpc-addr", raw, false);
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    return `http://${host}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
  }
  if (isSocketPath(raw)) return raw;
  throw invalidRpcAddr(raw);
}

export function normalizeBindAddr(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
  const portHint = flag === "--webhook-addr" ? "0..65535 (0 = ephemeral)" : "1..65535";
  const invalid = (hint: string): Error =>
    createCapcliError("E_CONTRACT_VIOLATION", `invalid ${flag} ${JSON.stringify(raw)}; ${hint}`, "caller");
  if (raw.startsWith("https://")) throw invalid("expected host:port (http only, terminate TLS externally)");
  if (!/^([^/:\s]+:\d+(\/\S*)?|:\d+(\/\S*)?|\[[^\]]+\]:\d+(\/\S*)?|http:\/\/\S+)$/.test(raw))
    throw invalid(`expected host:port with port ${portHint}`);
  const parsed = parseHostPort(flag, raw, flag === "--webhook-addr");
  if (flag === "--webhook-addr" && parsed.path !== "/") throw invalid("expected host:port without a path");
  const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
  return `${host}:${parsed.port}${parsed.path === "/" ? "" : parsed.path}`;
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
