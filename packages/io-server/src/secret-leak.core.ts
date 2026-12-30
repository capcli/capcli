import { DiagCode, type SecretLeakConfidence, createCapcliError, encodeBase64Pure, hexOfBytesCore, utf8Bytes } from "@capcli/protocol";

const MIN_SECRET_SCAN_LEN = 1;
const HIGH_CONFIDENCE_SECRET_LEN = 16;

type SecretLeakKind =
  | "raw"
  | "reversed"
  | "split"
  | "json_escaped"
  | "hex"
  | "base64"
  | "base64url"
  | "base64_offset"
  | "url_encoded"
  | "form_encoded"
  | "unicode_escaped"
  | "html_entity"
  | "utf16le_hex"
  | "utf16le_base64";

interface SecretLeakMatch {
  readonly kind: SecretLeakKind;
  readonly confidence: SecretLeakConfidence;
}

interface SecretForm {
  readonly kind: SecretLeakKind;
  readonly text: string;
}

const utf16leBytes = (sec: string): Uint8Array => {
  const out = new Uint8Array(sec.length * 2);
  for (let i = 0; i < sec.length; i += 1) {
    const unit = sec.charCodeAt(i);
    out[i * 2] = unit & 0xff;
    out[i * 2 + 1] = unit >> 8;
  }
  return out;
};

const base64UrlOf = (bytes: Uint8Array): string => encodeBase64Pure(bytes).replaceAll("+", "-").replaceAll("/", "_");

const offsetBase64Forms = (bytes: Uint8Array): readonly string[] =>
  [1, 2].flatMap((prefixLen) => {
    const padded = new Uint8Array(prefixLen + bytes.byteLength);
    padded.set(bytes, prefixLen);
    const encoded = encodeBase64Pure(padded);
    const start = prefixLen === 1 ? 2 : 3;
    const end = Math.floor(((prefixLen + bytes.byteLength) * 8) / 6);
    const slice = encoded.slice(start, end);
    return [slice, slice.replaceAll("+", "-").replaceAll("/", "_")];
  });

const unicodeEscapedForms = (sec: string): readonly string[] => {
  const units = [...sec].flatMap((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code > 0xffff ? [0xd800 + ((code - 0x10000) >> 10), 0xdc00 + ((code - 0x10000) & 0x3ff)] : [code];
  });
  const lower = units.map((unit) => `\\u${unit.toString(16).padStart(4, "0")}`).join("");
  return [lower, lower.toUpperCase().replaceAll("\\U", "\\u")];
};

const htmlEntityForms = (sec: string): readonly string[] => {
  const points = [...sec].map((char) => char.codePointAt(0) ?? 0);
  const decimal = points.map((point) => `&#${point};`).join("");
  const hex = points.map((point) => `&#x${point.toString(16)};`).join("");
  const named = sec
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
  const numericQuote = named.replaceAll("&apos;", "&#39;");
  return [decimal, hex, named, numericQuote];
};

const encodedForms = (sec: string, bytes: Uint8Array): readonly SecretForm[] => {
  const b64 = encodeBase64Pure(bytes);
  const b64Url = base64UrlOf(bytes);
  const utf16 = utf16leBytes(sec);
  return [
    { kind: "reversed", text: [...sec].reverse().join("") },
    { kind: "json_escaped", text: JSON.stringify(sec).slice(1, -1) },
    { kind: "hex", text: hexOfBytesCore(bytes) },
    { kind: "hex", text: hexOfBytesCore(bytes, true) },
    { kind: "base64", text: b64 },
    { kind: "base64", text: b64.replace(/=+$/, "") },
    { kind: "base64url", text: b64Url },
    { kind: "base64url", text: b64Url.replace(/=+$/, "") },
    ...offsetBase64Forms(bytes).map((text): SecretForm => ({ kind: "base64_offset", text })),
    { kind: "url_encoded", text: encodeURIComponent(sec) },
    { kind: "form_encoded", text: new URLSearchParams([["x", sec]]).toString().slice(2) },
    ...unicodeEscapedForms(sec).map((text): SecretForm => ({ kind: "unicode_escaped", text })),
    ...htmlEntityForms(sec).map((text): SecretForm => ({ kind: "html_entity", text })),
    { kind: "utf16le_hex", text: hexOfBytesCore(utf16) },
    { kind: "utf16le_hex", text: hexOfBytesCore(utf16, true) },
    { kind: "utf16le_base64", text: encodeBase64Pure(utf16) },
    { kind: "utf16le_base64", text: base64UrlOf(utf16) },
  ];
};

const secretForms = (sec: string): readonly SecretForm[] => {
  const seen = new Set<string>([sec]);
  const out: SecretForm[] = [{ kind: "raw", text: sec }];
  for (const form of encodedForms(sec, utf8Bytes(sec))) {
    if (form.text.length < MIN_SECRET_SCAN_LEN || seen.has(form.text)) continue;
    seen.add(form.text);
    out.push(form);
  }
  return out;
};

const matchOf = (sec: string, form: SecretForm): SecretLeakMatch => ({
  kind: form.kind,
  confidence:
    sec.length >= HIGH_CONFIDENCE_SECRET_LEN ||
    (sec.length >= 8 && form.kind !== "raw" && form.kind !== "reversed" && form.kind !== "split")
      ? "high"
      : "low",
});

const SEPARATOR_RE = /(?:[\s\-_.,;:/\\|'\"\[\]{}()<>\u200b\ufeff]|\u200c|\u200d)+/g;
const WHITESPACE_RE = /\s+/g;

const stripSeparators = (text: string): string => text.replace(SEPARATOR_RE, "");

const splitLeakMatch = (payloadText: string, sec: string): SecretLeakMatch | null => {
  const strippedSecret = stripSeparators(sec);
  if (strippedSecret.length < MIN_SECRET_SCAN_LEN) return null;
  if (!stripSeparators(payloadText).includes(strippedSecret)) return null;
  return { kind: "split", confidence: sec.length >= HIGH_CONFIDENCE_SECRET_LEN ? "high" : "low" };
};

const wrappedEncodingMatch = (payloadText: string, sec: string): SecretLeakMatch | null => {
  const compact = payloadText.replace(WHITESPACE_RE, "");
  if (compact === payloadText) return null;
  const bytes = utf8Bytes(sec);
  const forms: readonly SecretForm[] = [
    { kind: "hex", text: hexOfBytesCore(bytes) },
    { kind: "hex", text: hexOfBytesCore(bytes, true) },
    { kind: "base64", text: encodeBase64Pure(bytes).replace(/=+$/, "") },
    { kind: "base64url", text: base64UrlOf(bytes).replace(/=+$/, "") },
  ];
  for (const form of forms) {
    if (form.text.length >= MIN_SECRET_SCAN_LEN && compact.includes(form.text)) return { kind: form.kind, confidence: "high" };
  }
  return null;
};

export function findVaultLeakCore(payloadText: string, vaultLiterals: readonly string[]): SecretLeakMatch | null {
  let low: SecretLeakMatch | null = null;
  for (const sec of vaultLiterals) {
    if (sec.length < MIN_SECRET_SCAN_LEN) continue;
    for (const form of secretForms(sec)) {
      if (!payloadText.includes(form.text)) continue;
      const match = matchOf(sec, form);
      if (match.confidence === "high") return match;
      low ??= match;
    }
    for (const match of [splitLeakMatch(payloadText, sec), wrappedEncodingMatch(payloadText, sec)]) {
      if (match === null) continue;
      if (match.confidence === "high") return match;
      low ??= match;
    }
  }
  return low;
}

const redactSplitSecret = (text: string, sec: string): string => {
  const strippedSecret = stripSeparators(sec);
  if (strippedSecret.length < MIN_SECRET_SCAN_LEN) return text;
  let stripped = "";
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (stripSeparators(char).length === 0) continue;
    stripped += char;
    indexMap.push(i);
  }
  let out = text;
  const searchFrom = 0;
  for (;;) {
    const at = stripped.indexOf(strippedSecret, searchFrom);
    if (at < 0) return out;
    const start = indexMap[at] ?? 0;
    const end = (indexMap[at + strippedSecret.length - 1] ?? start) + 1;
    out = `${out.slice(0, start)}[REDACTED]${out.slice(end)}`;
    return redactSplitSecret(out, sec);
  }
};

const SHORT_SECRET_SCAN_LEN = 8;

const SECRET_CONTEXT_KEYS: readonly string[] = [
  "secret",
  "token",
  "password",
  "passwd",
  "apikey",
  "api_key",
  "api-key",
  "auth",
  "credential",
  "vault",
];

const isAlnumCore = (char: string): boolean => /[A-Za-z0-9]/.test(char);

const wordBeforeCore = (text: string, end: number): string => {
  let start = end;
  while (start > 0 && /[A-Za-z0-9_-]/.test(text[start - 1] ?? "")) start -= 1;
  return text.slice(start, end).toLowerCase();
};

const skipBackCore = (text: string, end: number, chars: string): number => {
  let idx = end;
  while (idx > 0 && chars.includes(text[idx - 1] ?? "")) idx -= 1;
  return idx;
};

const secretKeyedContextCore = (text: string, at: number): boolean => {
  let idx = skipBackCore(text, at, "\"'");
  idx = skipBackCore(text, idx, " \t\r\n");
  if (idx === 0 || (text[idx - 1] !== ":" && text[idx - 1] !== "=")) return false;
  idx = skipBackCore(text, idx - 1, " \t\r\n");
  idx = skipBackCore(text, idx, "\"'");
  const word = wordBeforeCore(text, idx);
  return SECRET_CONTEXT_KEYS.some((key) => word === key || word.endsWith(`_${key}`) || word.endsWith(`-${key}`));
};

const bearerContextCore = (text: string, at: number): boolean => {
  const idx = skipBackCore(text, at, " \t\r\n");
  return idx < at && wordBeforeCore(text, idx) === "bearer";
};

const shortSecretContextualCore = (payloadText: string, sec: string): boolean => {
  if (payloadText.trim() === sec) return true;
  let at = payloadText.indexOf(sec);
  while (at >= 0) {
    const after = payloadText[at + sec.length] ?? "";
    if (!isAlnumCore(after) && (secretKeyedContextCore(payloadText, at) || bearerContextCore(payloadText, at))) return true;
    at = payloadText.indexOf(sec, at + 1);
  }
  return false;
};

export function findVaultScanLeakCore(payloadText: string, vaultLiterals: readonly string[]): SecretLeakMatch | null {
  const match = findVaultLeakCore(
    payloadText,
    vaultLiterals.filter((sec) => sec.length >= SHORT_SECRET_SCAN_LEN),
  );
  if (match !== null) return match;
  for (const sec of vaultLiterals) {
    if (sec.length >= MIN_SECRET_SCAN_LEN && sec.length < SHORT_SECRET_SCAN_LEN && shortSecretContextualCore(payloadText, sec))
      return { kind: "raw", confidence: "low" };
  }
  return null;
}

export function assertNoVaultLeak(payloadText: string, vaultLiterals: readonly string[]): void {
  const match = findVaultLeakCore(payloadText, vaultLiterals);
  if (match !== null) {
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret detected in payload (confidence=${match.confidence} kind=${match.kind})`,
      culprit: "cell",
    });
  }
}

export function redactVaultLiteralsCore(
  text: string,
  vaultLiterals: readonly string[],
): { readonly text: string; readonly match: SecretLeakMatch | null } {
  const match = findVaultLeakCore(text, vaultLiterals);
  if (match === null) return { text, match };
  const forms = vaultLiterals
    .filter((sec) => sec.length >= MIN_SECRET_SCAN_LEN)
    .flatMap((sec) => secretForms(sec).map((form) => form.text))
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const form of forms) redacted = redacted.replaceAll(form, "[REDACTED]");
  for (const sec of vaultLiterals) redacted = redactSplitSecret(redacted, sec);
  return { text: redacted, match };
}
