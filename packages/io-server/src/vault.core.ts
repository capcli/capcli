import { DiagCode, type SecretLeakConfidence, createCapcliError, hexOfBytesCore, utf8Bytes } from "@capcli/protocol";
import type { SecretLeakForm, SecretLeakForms, SecretLeakKind, VaultCache, VaultFileFingerprint } from "./driver.types.js";

export const VAULT_MAGIC: Uint8Array = utf8Bytes("CAPVLT01");
export const KEY_ID_BYTES = 16;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const HEADER_BYTES: number = VAULT_MAGIC.byteLength + KEY_ID_BYTES + NONCE_BYTES + TAG_BYTES;

export type VaultKeyMaterial = { readonly id: string; readonly key: Uint8Array };
export type VaultKeys = { readonly current: VaultKeyMaterial; readonly previous?: VaultKeyMaterial | undefined };

export function isEncryptedVaultBytesCore(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VAULT_MAGIC.byteLength && VAULT_MAGIC.every((byte, i) => bytes[i] === byte);
}

export function createVaultCacheCore(): VaultCache {
  return { secrets: new Map(), envSourceLogged: new Set(), leakForms: new Map() };
}

export function readVaultCacheCore(cache: VaultCache, cacheKey: string, fingerprint: VaultFileFingerprint): string | null {
  const hit = cache.secrets.get(cacheKey);
  if (hit === undefined) return null;
  const fp = hit.fingerprint;
  const matches =
    fp.ino === fingerprint.ino && fp.size === fingerprint.size && fp.mtimeNs === fingerprint.mtimeNs && fp.sha256 === fingerprint.sha256;
  return matches ? hit.value : null;
}

export const primaryVaultEnvKeyCore = (rel: string): string => `CAPCLI_SECRET_V2_${hexOfBytesCore(utf8Bytes(rel), true)}`;

const MIN_SECRET_SCAN_LEN = 1;
const HIGH_CONFIDENCE_SECRET_LEN = 16;
const SHORT_SECRET_SCAN_LEN = 8;

export type SecretLeakMatch = { readonly kind: SecretLeakKind; readonly confidence: SecretLeakConfidence };
type FindVaultLeakOptions = { readonly shortSecrets?: "anywhere" | "contextual" | undefined };

type EncodeBase64 = (bytes: Uint8Array) => string;

const utf16leBytes = (sec: string): Uint8Array =>
  Uint8Array.from({ length: sec.length * 2 }, (_v, i) => (i % 2 === 0 ? sec.charCodeAt(i >> 1) & 0xff : sec.charCodeAt(i >> 1) >> 8));

const base64UrlOf = (encodeBase64: EncodeBase64, bytes: Uint8Array): string =>
  encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_");

const offsetBase64Forms = (encodeBase64: EncodeBase64, bytes: Uint8Array): readonly string[] =>
  [1, 2].flatMap((prefixLen) => {
    const padded = new Uint8Array(prefixLen + bytes.byteLength);
    padded.set(bytes, prefixLen);
    const encoded = encodeBase64(padded);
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
  const named = (
    [
      ["&", "&amp;"],
      ["<", "&lt;"],
      [">", "&gt;"],
      ['"', "&quot;"],
      ["'", "&apos;"],
    ] as const
  ).reduce((text, [from, to]) => text.replaceAll(from, to), sec);
  return [
    points.map((point) => `&#${point};`).join(""),
    points.map((point) => `&#x${point.toString(16)};`).join(""),
    named,
    named.replaceAll("&apos;", "&#39;"),
  ];
};

const encodedForms = (encodeBase64: EncodeBase64, sec: string, bytes: Uint8Array): readonly SecretLeakForm[] => {
  const b64 = encodeBase64(bytes);
  const b64Url = base64UrlOf(encodeBase64, bytes);
  const utf16 = utf16leBytes(sec);
  const pairs: readonly (readonly [SecretLeakKind, string])[] = [
    ["reversed", [...sec].reverse().join("")],
    ["json_escaped", JSON.stringify(sec).slice(1, -1)],
    ["hex", hexOfBytesCore(bytes)],
    ["hex", hexOfBytesCore(bytes, true)],
    ["base64", b64],
    ["base64", b64.replace(/=+$/, "")],
    ["base64url", b64Url],
    ["base64url", b64Url.replace(/=+$/, "")],
    ...offsetBase64Forms(encodeBase64, bytes).map((text): readonly [SecretLeakKind, string] => ["base64_offset", text]),
    ["url_encoded", encodeURIComponent(sec)],
    ["form_encoded", new URLSearchParams([["x", sec]]).toString().slice(2)],
    ...unicodeEscapedForms(sec).map((text): readonly [SecretLeakKind, string] => ["unicode_escaped", text]),
    ...htmlEntityForms(sec).map((text): readonly [SecretLeakKind, string] => ["html_entity", text]),
    ["utf16le_hex", hexOfBytesCore(utf16)],
    ["utf16le_hex", hexOfBytesCore(utf16, true)],
    ["utf16le_base64", encodeBase64(utf16)],
    ["utf16le_base64", base64UrlOf(encodeBase64, utf16)],
  ];
  return pairs.map(([kind, text]): SecretLeakForm => ({ kind, text }));
};

const SEPARATOR_RE = /(?:[\s\-_.,;:/\\|'"\[\]{}()<>\u200b\ufeff]|\u200c|\u200d)+/g;
const WHITESPACE_RE = /\s+/g;
const stripSeparators = (text: string): string => text.replace(SEPARATOR_RE, "");

export function buildLeakFormsCore(secret: string, encodeBase64: EncodeBase64): SecretLeakForms {
  if (secret.length < MIN_SECRET_SCAN_LEN) return { secret, forms: [], strippedSecret: "", wrappedForms: [] };
  const bytes = utf8Bytes(secret);
  const seen = new Set<string>([secret]);
  const forms: SecretLeakForm[] = [{ kind: "raw", text: secret }];
  for (const form of encodedForms(encodeBase64, secret, bytes)) {
    if (form.text.length < MIN_SECRET_SCAN_LEN || seen.has(form.text)) continue;
    seen.add(form.text);
    forms.push(form);
  }
  return {
    secret,
    forms,
    strippedSecret: stripSeparators(secret),
    wrappedForms: [
      { kind: "hex", text: hexOfBytesCore(bytes) },
      { kind: "hex", text: hexOfBytesCore(bytes, true) },
      { kind: "base64", text: encodeBase64(bytes).replace(/=+$/, "") },
      { kind: "base64url", text: base64UrlOf(encodeBase64, bytes).replace(/=+$/, "") },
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
  for (const form of bundle.wrappedForms)
    if (form.text.length >= MIN_SECRET_SCAN_LEN && compact.includes(form.text)) return { kind: form.kind, confidence: "high" };
  return null;
};

const scanBundles = (payloadText: string, bundles: readonly SecretLeakForms[]): SecretLeakMatch | null => {
  let low: SecretLeakMatch | null = null;
  for (const bundle of bundles) {
    if (bundle.secret.length < MIN_SECRET_SCAN_LEN) continue;
    const candidates: readonly (SecretLeakMatch | null)[] = [
      ...bundle.forms.filter((form) => payloadText.includes(form.text)).map((form) => matchOf(bundle.secret, form)),
      splitLeakMatch(payloadText, bundle),
      wrappedEncodingMatch(payloadText, bundle),
    ];
    for (const match of candidates) {
      if (match === null) continue;
      if (match.confidence === "high") return match;
      low ??= match;
    }
  }
  return low;
};

const SECRET_CONTEXT_KEYS: readonly string[] = "secret token password passwd apikey api_key api-key auth credential vault".split(" ");
const isWordChar = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9_-]/.test(char);
const isSpaceChar = (char: string | undefined): boolean => char !== undefined && /\s/.test(char);
const skipBack = (text: string, end: number, pred: (char: string | undefined) => boolean): number => {
  let i = end;
  while (i > 0 && pred(text[i - 1])) i -= 1;
  return i;
};
const boundaryBefore = (text: string, start: number): boolean => {
  const unquoted = skipBack(text, start, (char) => char === '"' || char === "'");
  return unquoted === 0 || !isWordChar(text[unquoted - 1]);
};
const keyBoundaryBefore = (text: string, keyStart: number): boolean => {
  if (boundaryBefore(text, keyStart)) return true;
  const before = text[keyStart - 1];
  if (before !== "_" && before !== "-") return false;
  return boundaryBefore(text, skipBack(text, keyStart, isWordChar));
};
const contextualAt = (text: string, secStart: number): boolean => {
  const bearerEnd = skipBack(text, secStart, isSpaceChar);
  if (bearerEnd < secStart && text.slice(bearerEnd - 6, bearerEnd).toLowerCase() === "bearer" && boundaryBefore(text, bearerEnd - 6))
    return true;
  let i = skipBack(text, secStart, (char) => char === '"' || char === "'");
  i = skipBack(text, i, isSpaceChar);
  if (text[i - 1] !== ":" && text[i - 1] !== "=") return false;
  i = skipBack(text, i - 1, isSpaceChar);
  i = skipBack(text, i, (char) => char === '"' || char === "'");
  const head = text.slice(0, i).toLowerCase();
  return SECRET_CONTEXT_KEYS.some((key) => head.endsWith(key) && keyBoundaryBefore(text, i - key.length));
};
const shortSecretContextual = (payloadText: string, sec: string): boolean => {
  if (payloadText.trim() === sec) return true;
  for (let at = payloadText.indexOf(sec); at !== -1; at = payloadText.indexOf(sec, at + 1)) {
    const after = payloadText[at + sec.length];
    if ((after === undefined || !/[A-Za-z0-9]/.test(after)) && contextualAt(payloadText, at)) return true;
  }
  return false;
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

export function assertNoVaultLeak(payloadText: string, bundles: readonly SecretLeakForms[]): void {
  const match = findVaultLeak(payloadText, bundles);
  if (match !== null)
    throw createCapcliError({
      code: DiagCode.E_SECRET_LEAK,
      remedy: `vault secret detected in payload (confidence=${match.confidence} kind=${match.kind})`,
      culprit: "cell",
    });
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
