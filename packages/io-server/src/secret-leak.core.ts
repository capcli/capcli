import { DiagCode, type SecretLeakConfidence, createCapcliError, encodeBase64Pure, hexOfBytesCore, utf8Bytes } from "@capcli/protocol";
import type { SecretLeakForm, SecretLeakForms, SecretLeakKind } from "./driver.types.js";

const MIN_SECRET_SCAN_LEN = 1;
const HIGH_CONFIDENCE_SECRET_LEN = 16;
const SHORT_SECRET_SCAN_LEN = 8;

export interface SecretLeakMatch {
  readonly kind: SecretLeakKind;
  readonly confidence: SecretLeakConfidence;
}

interface FindVaultLeakOptions {
  readonly shortSecrets?: "anywhere" | "contextual" | undefined;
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

const encodedForms = (sec: string, bytes: Uint8Array): readonly SecretLeakForm[] => {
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
    ...offsetBase64Forms(bytes).map((text): SecretLeakForm => ({ kind: "base64_offset", text })),
    { kind: "url_encoded", text: encodeURIComponent(sec) },
    { kind: "form_encoded", text: new URLSearchParams([["x", sec]]).toString().slice(2) },
    ...unicodeEscapedForms(sec).map((text): SecretLeakForm => ({ kind: "unicode_escaped", text })),
    ...htmlEntityForms(sec).map((text): SecretLeakForm => ({ kind: "html_entity", text })),
    { kind: "utf16le_hex", text: hexOfBytesCore(utf16) },
    { kind: "utf16le_hex", text: hexOfBytesCore(utf16, true) },
    { kind: "utf16le_base64", text: encodeBase64Pure(utf16) },
    { kind: "utf16le_base64", text: base64UrlOf(utf16) },
  ];
};

const secretForms = (sec: string): readonly SecretLeakForm[] => {
  const seen = new Set<string>([sec]);
  const out: SecretLeakForm[] = [{ kind: "raw", text: sec }];
  for (const form of encodedForms(sec, utf8Bytes(sec))) {
    if (form.text.length < MIN_SECRET_SCAN_LEN || seen.has(form.text)) continue;
    seen.add(form.text);
    out.push(form);
  }
  return out;
};

const SEPARATOR_RE = /(?:[\s\-_.,;:/\\|'\"\[\]{}()<>\u200b\ufeff]|\u200c|\u200d)+/g;
const WHITESPACE_RE = /\s+/g;

const stripSeparators = (text: string): string => text.replace(SEPARATOR_RE, "");

export function buildSecretLeakFormsCore(secret: string): SecretLeakForms {
  if (secret.length < MIN_SECRET_SCAN_LEN) return { secret, forms: [], strippedSecret: "", wrappedForms: [] };
  const bytes = utf8Bytes(secret);
  return {
    secret,
    forms: secretForms(secret),
    strippedSecret: stripSeparators(secret),
    wrappedForms: [
      { kind: "hex", text: hexOfBytesCore(bytes) },
      { kind: "hex", text: hexOfBytesCore(bytes, true) },
      { kind: "base64", text: encodeBase64Pure(bytes).replace(/=+$/, "") },
      { kind: "base64url", text: base64UrlOf(bytes).replace(/=+$/, "") },
    ],
  };
}

const matchOf = (sec: string, form: SecretLeakForm): SecretLeakMatch => ({
  kind: form.kind,
  confidence:
    sec.length >= HIGH_CONFIDENCE_SECRET_LEN ||
    (sec.length >= SHORT_SECRET_SCAN_LEN && form.kind !== "raw" && form.kind !== "reversed" && form.kind !== "split")
      ? "high"
      : "low",
});

const splitLeakMatch = (payloadText: string, bundle: SecretLeakForms): SecretLeakMatch | null => {
  if (bundle.strippedSecret.length < MIN_SECRET_SCAN_LEN) return null;
  if (!stripSeparators(payloadText).includes(bundle.strippedSecret)) return null;
  return { kind: "split", confidence: bundle.secret.length >= HIGH_CONFIDENCE_SECRET_LEN ? "high" : "low" };
};

const wrappedEncodingMatch = (payloadText: string, bundle: SecretLeakForms): SecretLeakMatch | null => {
  const compact = payloadText.replace(WHITESPACE_RE, "");
  if (compact === payloadText) return null;
  for (const form of bundle.wrappedForms) {
    if (form.text.length >= MIN_SECRET_SCAN_LEN && compact.includes(form.text)) return { kind: form.kind, confidence: "high" };
  }
  return null;
};

const scanBundles = (payloadText: string, bundles: readonly SecretLeakForms[]): SecretLeakMatch | null => {
  let low: SecretLeakMatch | null = null;
  for (const bundle of bundles) {
    if (bundle.secret.length < MIN_SECRET_SCAN_LEN) continue;
    for (const form of bundle.forms) {
      if (!payloadText.includes(form.text)) continue;
      const match = matchOf(bundle.secret, form);
      if (match.confidence === "high") return match;
      low ??= match;
    }
    for (const match of [splitLeakMatch(payloadText, bundle), wrappedEncodingMatch(payloadText, bundle)]) {
      if (match === null) continue;
      if (match.confidence === "high") return match;
      low ??= match;
    }
  }
  return low;
};

export function findVaultLeak(
  payloadText: string,
  bundles: readonly SecretLeakForms[],
  opts: FindVaultLeakOptions = {},
): SecretLeakMatch | null {
  if (opts.shortSecrets !== "contextual") return scanBundles(payloadText, bundles);
  const match = scanBundles(
    payloadText,
    bundles.filter((bundle) => bundle.secret.length >= SHORT_SECRET_SCAN_LEN),
  );
  if (match !== null) return match;
  for (const bundle of bundles) {
    const sec = bundle.secret;
    if (sec.length >= MIN_SECRET_SCAN_LEN && sec.length < SHORT_SECRET_SCAN_LEN && shortSecretContextual(payloadText, sec))
      return { kind: "raw", confidence: "low" };
  }
  return null;
}

const redactSplitSecret = (text: string, bundle: SecretLeakForms): string => {
  const strippedSecret = bundle.strippedSecret;
  if (strippedSecret.length < MIN_SECRET_SCAN_LEN) return text;
  let stripped = "";
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (stripSeparators(char).length === 0) continue;
    stripped += char;
    indexMap.push(i);
  }
  const at = stripped.indexOf(strippedSecret);
  if (at < 0) return text;
  const start = indexMap[at] ?? 0;
  const end = (indexMap[at + strippedSecret.length - 1] ?? start) + 1;
  return redactSplitSecret(`${text.slice(0, start)}[REDACTED]${text.slice(end)}`, bundle);
};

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

const isAlnum = (char: string): boolean => /[A-Za-z0-9]/.test(char);

const wordBefore = (text: string, end: number): string => {
  let start = end;
  while (start > 0 && /[A-Za-z0-9_-]/.test(text[start - 1] ?? "")) start -= 1;
  return text.slice(start, end).toLowerCase();
};

const skipBack = (text: string, end: number, chars: string): number => {
  let idx = end;
  while (idx > 0 && chars.includes(text[idx - 1] ?? "")) idx -= 1;
  return idx;
};

const secretKeyedContext = (text: string, at: number): boolean => {
  let idx = skipBack(text, at, "\"'");
  idx = skipBack(text, idx, " \t\r\n");
  if (idx === 0 || (text[idx - 1] !== ":" && text[idx - 1] !== "=")) return false;
  idx = skipBack(text, idx - 1, " \t\r\n");
  idx = skipBack(text, idx, "\"'");
  const word = wordBefore(text, idx);
  return SECRET_CONTEXT_KEYS.some((key) => word === key || word.endsWith(`_${key}`) || word.endsWith(`-${key}`));
};

const bearerContext = (text: string, at: number): boolean => {
  const idx = skipBack(text, at, " \t\r\n");
  return idx < at && wordBefore(text, idx) === "bearer";
};

const shortSecretContextual = (payloadText: string, sec: string): boolean => {
  if (payloadText.trim() === sec) return true;
  let at = payloadText.indexOf(sec);
  while (at >= 0) {
    const after = payloadText[at + sec.length] ?? "";
    if (!isAlnum(after) && (secretKeyedContext(payloadText, at) || bearerContext(payloadText, at))) return true;
    at = payloadText.indexOf(sec, at + 1);
  }
  return false;
};

export function assertNoVaultLeak(payloadText: string, bundles: readonly SecretLeakForms[]): void {
  const match = findVaultLeak(payloadText, bundles);
  if (match !== null) {
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret detected in payload (confidence=${match.confidence} kind=${match.kind})`,
      culprit: "cell",
    });
  }
}

export function redactVaultFormsCore(
  text: string,
  bundles: readonly SecretLeakForms[],
): { readonly text: string; readonly match: SecretLeakMatch | null } {
  const match = findVaultLeak(text, bundles);
  if (match === null) return { text, match };
  const forms = bundles
    .filter((bundle) => bundle.secret.length >= MIN_SECRET_SCAN_LEN)
    .flatMap((bundle) => bundle.forms.map((form) => form.text))
    .sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const form of forms) redacted = redacted.replaceAll(form, "[REDACTED]");
  for (const bundle of bundles) redacted = redactSplitSecret(redacted, bundle);
  return { text: redacted, match };
}
