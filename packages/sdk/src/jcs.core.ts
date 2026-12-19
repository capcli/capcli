import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";

const MAX_DEPTH = 64;
const WS_RE = /[ \t\n\r]*/y;
const NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
// biome-ignore lint/suspicious/noControlCharactersInRegex: RFC 8785 requires rejecting raw control chars in strings
const STR_RE = /"(?:[^"\\\u0000-\u001F]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const assertStr = (s: string): string => {
  if (!s.isWellFormed()) throw createCapcliError("E_CONTRACT_VIOLATION", "lone surrogate in JCS string");
  return s;
};
const assertNum = (n: number): number => {
  if (!Number.isFinite(n) || Object.is(n, -0)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid JCS number");
  return n;
};
const assertKey = (k: string): string => {
  if (k === "__proto__") throw createCapcliError("E_CONTRACT_VIOLATION", "forbidden __proto__ key");
  return assertStr(k);
};

/** RFC 8785 canonical JSON serializer. */
export function canonicalizeJcsCore(value: JcsValue): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") return String(assertNum(value));
  if (typeof value === "string") return JSON.stringify(assertStr(value));
  if (Array.isArray(value)) return `[${value.map(canonicalizeJcsCore).join(",")}]`;
  if (!isPlain(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
  return `{${Object.keys(value)
    .sort()
    .map((k) => {
      const v = value[assertKey(k)];
      if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `undefined JCS value for ${k}`);
      return `${JSON.stringify(k)}:${canonicalizeJcsCore(v as JcsValue)}`;
    })
    .join(",")}}`;
}

/** Strict RFC 8259/8785 parser rejecting dup keys, __proto__, -0, lone surrogates, depth > 64. */
export function parseJcsCore(raw: string): JcsValue {
  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", "expected JSON string");
  let i = 0;
  const fail: (msg: string) => never = (msg) => {
    throw createCapcliError("E_CONTRACT_VIOLATION", `${msg} at ${i}`);
  };
  const ws = (): void => {
    WS_RE.lastIndex = i;
    WS_RE.exec(raw);
    i = WS_RE.lastIndex;
  };
  const eat = (ch: string): boolean => {
    if (raw[i] !== ch) return false;
    i += 1;
    return true;
  };
  const match = (re: RegExp, msg: string): string => {
    re.lastIndex = i;
    const tok = re.exec(raw)?.[0];
    if (tok === undefined) return fail(msg);
    i = re.lastIndex;
    return tok;
  };
  const str = (): string => assertStr(JSON.parse(match(STR_RE, "invalid string")) as string);
  const val = (d: number): JcsValue => {
    if (d > MAX_DEPTH) return fail("nesting depth exceeded");
    ws();
    const ch = raw[i];
    if (ch === '"') return str();
    if (ch === "[") return arr(d + 1);
    if (ch === "{") return obj(d + 1);
    if (raw.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (raw.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (raw.startsWith("null", i)) {
      i += 4;
      return null;
    }
    return assertNum(Number(match(NUM_RE, "unexpected token")));
  };
  const arr = (d: number): JcsValue[] => {
    i += 1;
    ws();
    const out: JcsValue[] = [];
    if (eat("]")) return out;
    do {
      out.push(val(d));
      ws();
    } while (eat(","));
    return eat("]") ? out : fail("expected ]");
  };
  const obj = (d: number): JcsObject => {
    i += 1;
    ws();
    const out: Record<string, JcsValue> = {};
    if (eat("}")) return out;
    const seen = new Set<string>();
    do {
      ws();
      const k = assertKey(str());
      if (seen.has(k)) return fail(`duplicate key ${k}`);
      seen.add(k);
      ws();
      if (!eat(":")) return fail("expected :");
      out[k] = val(d);
      ws();
    } while (eat(","));
    return eat("}") ? out : fail("expected }");
  };
  const res = val(0);
  ws();
  return i === raw.length ? res : fail("trailing input");
}

/** Validate plain JSON value recursively with RFC 8785 constraints. */
export function assertStrictJcsCore(value: unknown): JcsValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return assertStr(value);
  if (typeof value === "number") return assertNum(value);
  if (Array.isArray(value)) return value.map((item) => assertStrictJcsCore(item));
  if (!isPlain(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [assertKey(k), assertStrictJcsCore(v)]));
}

export function canonicalizeEnvelopeCore(value: object): string {
  return canonicalizeJcsCore(assertStrictJcsCore(value));
}

export function isJcsObjectValueCore(value: JcsValue | undefined | null): value is JcsObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
