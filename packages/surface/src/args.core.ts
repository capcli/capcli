import { type CapcliVerb, FROZEN_LIMITS, type RegistryViewEntry, TOKEN_CAGE, createCapcliError, parseBindAddrCore } from "@capcli/protocol";

export const MAX_BUDGET_TOKENS: number = TOKEN_CAGE.L3_LEAF_TOKENS;
export const MAX_TURN_BUDGET: number = 1_000_000;
export const MAX_LIMIT_ROWS: number = FROZEN_LIMITS.MAX_VIEW_ROWS;

const editDistance = (a: string, b: string): number => {
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array.from({ length: b.length }, () => 0)]);
  for (let j = 1; j <= b.length; j++) {
    const row = rows[0];
    if (row !== undefined) row[j] = j;
  }
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const row = rows[i];
      const prev = rows[i - 1];
      if (row !== undefined && prev !== undefined) row[j] = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
  }
  return rows[a.length]?.[b.length] ?? Number.MAX_SAFE_INTEGER;
};

export function didYouMeanCore(input: string, candidates: readonly string[]): string | undefined {
  const clean = input.replace(/^--/, "");
  let best: string | undefined;
  let bestDist = Number.MAX_SAFE_INTEGER;
  for (const cand of candidates) {
    const dist = editDistance(clean, cand.replace(/^--/, ""));
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  const threshold = Math.max(2, Math.floor(clean.length / 3));
  return bestDist <= threshold ? best : undefined;
}

export const suggestionSuffixCore = (input: string, candidates: readonly string[]): string => {
  const hit = didYouMeanCore(input, candidates);
  return hit !== undefined && hit !== input ? `; did you mean ${hit}?` : "";
};

export const UNIVERSAL_FLAG_VERBS: Readonly<Record<string, readonly CapcliVerb[] | "all">> = Object.freeze({
  "--permit": "all",
  "--scope-key": ["init", "query", "inspect", "emit", "status", "permit", "data"] as const,
  "--intent": ["emit", "apply"] as const,
  "--corr": ["emit"] as const,
  "--pick": ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const,
  "--out": ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const,
  "--dry-run": ["init", "emit", "apply", "permit", "data"] as const,
  "--confirm": ["emit", "permit", "data"] as const,
  "--env": "all",
  "--quiet": ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const,
  "--no-color": ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const,
  "--format": ["init", "up", "down", "query", "inspect", "emit", "status", "verify", "apply", "permit", "data"] as const,
  "--help": "all",
  "--state-dir": "all",
});

export const universalFlagAllowedCore = (flag: string, verb: CapcliVerb): boolean => {
  const allowed = UNIVERSAL_FLAG_VERBS[flag];
  return allowed === undefined || allowed === "all" || allowed.includes(verb);
};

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

export function normalizeRpcAddrCore(raw: string, verb: "init" | "up"): string {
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

export function normalizeBindAddrCore(flag: "--webhook-addr" | "--mcp-addr", raw: string): string {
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

export function assertMirrorUriCore(raw: string): string {
  if (raw === "none") return raw;
  if (!/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/[^\s?#]*)?$/.test(raw))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid --mirror ${JSON.stringify(raw)}; expected s3://<bucket>[/<prefix>] or none`,
      "caller",
    );
  return raw;
}

const RIGHT_RE =
  /^(verify|apply|blob:put|(emit|io):[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*|\.\*)?|(emit|io|view|approve):\*|view:([a-z][a-z0-9_]*|resource:[a-z][a-z0-9_]*)|approve:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*)$/;

export function assertRightGrammarCore(right: string): void {
  if (!RIGHT_RE.test(right))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid right ${JSON.stringify(right)}; expected verify, apply, blob:put, emit:<cell>.<msg|*>, io:<resource>.<op>, view:<view>, view:resource:<id>, or approve:<name>[.<name>]; bare * is root-only and not grantable`,
      "caller",
    );
}

export function assertSyncTokenCore(flag: string, raw: string): void {
  if (flag === "--have" && !/^[^:\s]+:(0|[1-9][0-9]*)$/.test(raw))
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --have ${JSON.stringify(raw)}; expected <attestation>:<cas>`, "caller");
  if (flag !== "--have" && !/^[A-Za-z0-9][A-Za-z0-9._:@/,-]*~?[A-Za-z0-9._:@/,-]*$/.test(raw))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid ${flag} token ${JSON.stringify(raw)}; pass the token verbatim from a prior frame`,
      "caller",
    );
}

export function assertAfterCursorCore(raw: string): void {
  if (!/^-?[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(raw))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid --after cursor ${JSON.stringify(raw)}; expected the next_cursor value from a prior page`,
      "caller",
    );
}

export function parseAfterCursorCore(
  viewId: string,
  entry: RegistryViewEntry,
  after: string | undefined,
): { readonly key: string | undefined; readonly priority: number | undefined } {
  if (after === undefined) return { key: undefined, priority: undefined };
  assertAfterCursorCore(after);
  if (entry.priority_col !== undefined) {
    const match = /^(-?\d+(?:\.\d+)?):(.+)$/.exec(after);
    if (match === null)
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `invalid --after cursor ${JSON.stringify(after)} for priority view ${viewId}; expected the next_cursor value from a prior page (<${entry.priority_col}>:<${entry.key_col}>)`,
        "caller",
      );
    return { key: match[2], priority: Number(match[1]) };
  }
  const keyCol = entry.columns.find((col) => col.name === entry.key_col);
  if (keyCol !== undefined && (keyCol.type === "int" || keyCol.type === "number") && !/^-?\d+(?:\.\d+)?$/.test(after))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid --after cursor ${JSON.stringify(after)} for view ${viewId}; expected a numeric ${entry.key_col} next_cursor from a prior page`,
      "caller",
    );
  return { key: after, priority: undefined };
}

export function assertBudgetCore(raw: number): void {
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_BUDGET_TOKENS)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `--budget must be an integer 1..${MAX_BUDGET_TOKENS}`,
      "caller",
      raw,
      MAX_BUDGET_TOKENS,
    );
}

export function assertLimitCore(raw: number): void {
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT_ROWS)
    throw createCapcliError("E_CONTRACT_VIOLATION", `--limit must be an integer 1..${MAX_LIMIT_ROWS}`, "caller", raw, MAX_LIMIT_ROWS);
}

export const CELL_ID_RE: RegExp = /^[a-z][a-z0-9_]*$/;

export function assertCellIdCore(flag: string, raw: string): void {
  if (!CELL_ID_RE.test(raw))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid ${flag} ${JSON.stringify(raw)}; expected a cell id like escrow_order`,
      "caller",
    );
}

export function assertFieldsKnownCore(viewId: string, fields: readonly string[] | undefined, entry: RegistryViewEntry): void {
  if (fields === undefined) return;
  const columns = new Set(entry.columns.map((col) => col.name));
  for (const field of fields) {
    if (!columns.has(field))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `unknown --fields field ${JSON.stringify(field)} for view ${viewId}; valid fields: ${[...columns].join(", ")}`,
        "caller",
      );
  }
}
