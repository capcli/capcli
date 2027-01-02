import { decodeUtf8 } from "./bytes.core.js";
import { assertJsonText } from "./decode.core.js";
import { contractError, createCapcliError } from "./diagnostics.core.js";
import { objectEntries } from "./record.core.js";

const SIGNATURES: Readonly<Record<string, readonly (readonly number[])[]>> = {
  "application/pdf": [[0x25, 0x50, 0x44, 0x46, 0x2d]],
  "image/png": [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  "image/jpeg": [[0xff, 0xd8, 0xff]],
  "image/gif": [
    [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
    [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  ],
  "image/bmp": [[0x42, 0x4d]],
  "image/x-icon": [[0x00, 0x00, 0x01, 0x00]],
  "image/tiff": [
    [0x49, 0x49, 0x2a, 0x00],
    [0x4d, 0x4d, 0x00, 0x2a],
  ],
  "application/zip": [
    [0x50, 0x4b, 0x03, 0x04],
    [0x50, 0x4b, 0x05, 0x06],
    [0x50, 0x4b, 0x07, 0x08],
  ],
  "application/gzip": [[0x1f, 0x8b]],
  "application/x-gzip": [[0x1f, 0x8b]],
  "audio/mpeg": [[0x49, 0x44, 0x33]],
  "audio/wav": [[0x52, 0x49, 0x46, 0x46]],
  "audio/x-wav": [[0x52, 0x49, 0x46, 0x46]],
  "image/webp": [[0x52, 0x49, 0x46, 0x46]],
};

const ZIP_FAMILY: readonly string[] = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/java-archive",
  "application/epub+zip",
];

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((byte, idx) => bytes[offset + idx] === byte);

const asciiAt = (bytes: Uint8Array, offset: number, text: string): boolean =>
  hasPrefix(
    bytes,
    [...text].map((ch) => ch.charCodeAt(0)),
    offset,
  );

function sniffKnownMimeCore(bytes: Uint8Array): string | null {
  for (const [mime, signatures] of objectEntries(SIGNATURES)) {
    if (mime === "image/webp" || mime === "audio/wav" || mime === "audio/x-wav") continue;
    if (signatures.some((sig) => hasPrefix(bytes, sig))) return mime;
  }
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) return "image/webp";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE")) return "audio/wav";
  if (asciiAt(bytes, 4, "ftyp")) return "video/mp4";
  return null;
}

function decodeTextCore(bytes: Uint8Array): string | null {
  try {
    return decodeUtf8(bytes);
  } catch {
    return null;
  }
}

const DETECTED_REQUIRED: Readonly<Record<string, string>> = {
  "image/webp": "image/webp",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "video/mp4": "video/mp4",
};

function assertSignatureMimeCore(bytes: Uint8Array, declared: string, detected: string | null): void {
  const required = DETECTED_REQUIRED[declared];
  if (required !== undefined && detected !== required)
    throw contractError(
      `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "unknown binary"}; pass the correct --mime or fix the file`,
    );
  const signatures = SIGNATURES[declared] ?? (ZIP_FAMILY.includes(declared) ? SIGNATURES["application/zip"] : undefined);
  if (signatures !== undefined && !signatures.some((sig) => hasPrefix(bytes, sig)))
    throw contractError(
      `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "unknown binary"}; pass the correct --mime or fix the file`,
    );
}

const isJsonMime = (declared: string): boolean => declared === "application/json" || declared.endsWith("+json");
const isXmlMime = (declared: string): boolean =>
  declared === "application/xml" || declared === "image/svg+xml" || declared.endsWith("+xml");
const isTextMime = (declared: string): boolean => declared.startsWith("text/") || isJsonMime(declared) || isXmlMime(declared);

function assertTextMimeCore(bytes: Uint8Array, declared: string, detected: string | null): void {
  const text = decodeTextCore(bytes);
  if (text === null || bytes.includes(0))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "binary data"}; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
  if (detected !== null)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as ${detected}; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
  if (isJsonMime(declared)) {
    try {
      assertJsonText(text);
    } catch {
      throw createCapcliError({
        code: "E_CONTRACT_VIOLATION",
        remedy: `blob mime mismatch: declared ${declared} but content sniffs as invalid JSON text; pass the correct --mime or fix the file`,
        culprit: "caller",
      });
    }
  }
  if (isXmlMime(declared) && !text.trimStart().startsWith("<"))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as non-XML text; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
}

export function assertBlobMimeMatches(bytes: Uint8Array, mime: string): void {
  const declared = (mime.split(";")[0] ?? "").trim().toLowerCase();
  if (declared.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "blob mime must be a non-empty mime type", culprit: "caller" });
  const detected = sniffKnownMimeCore(bytes);
  assertSignatureMimeCore(bytes, declared, detected);
  if (isTextMime(declared)) assertTextMimeCore(bytes, declared, detected);
}
