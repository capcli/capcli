import type { EngineStoreHandle, RegistryJson, SourceArchiveEntry } from "@capcli/protocol";
import {
  decodeBase64Adapter,
  decodeBase64TextAdapter,
  encodeBase64Adapter,
  encodeBase64BytesAdapter,
  hmacSha256HexAdapter,
  sha256BytesAdapter,
  sha256HexAdapter,
} from "./crypto.adapter.js";
import type { EgressFetchRequest, HttpTransportResponse, ReadCappedStreamFn } from "./engine-registry.types.js";
import {
  fileExistsAdapter,
  readConfinedBytesAdapter,
  readFileBytesAdapter,
  readOptionalFileTextAdapter,
  unlinkFileAdapter,
  walkSafeDirAdapter,
  writeConfinedFileAdapter,
  writeFileAtomicAdapter,
} from "./fs-safe.adapter.js";
import { fetchWithHardenedRedirectsAdapter } from "./http-egress.adapter.js";
import { assertSafeIpLiteralCore } from "./io.core.js";
import { parseRegistryJsonCore } from "./registry.core.js";
import { newUuidAdapter, nowMsAdapter, sleepMsAdapter, stderrLogAdapter } from "./runtime.adapter.js";
import { withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import type { DbSession } from "./sqlite-row.types.js";
import { readCappedStreamAdapter } from "./stream.adapter.js";
import { deriveWebhookDedupKeyCore, extractWebhookFieldsCore, formatWebhookTargetCore } from "./webhook.core.js";

export const sha256Hex = (data: string): string => sha256HexAdapter(data);
export const sha256Bytes = (bytes: Uint8Array): string => sha256BytesAdapter(bytes);
export const hmacSha256Hex = (key: string, message: string): string => hmacSha256HexAdapter(key, message);
export const encodeBase64 = (data: string): string => encodeBase64Adapter(data);
export const encodeBase64Bytes = (bytes: Uint8Array): string => encodeBase64BytesAdapter(bytes);
export const decodeBase64 = (encoded: string): Uint8Array => decodeBase64Adapter(encoded);
export const decodeBase64Text = (encoded: string): string => decodeBase64TextAdapter(encoded);
export const nowMs = (): number => nowMsAdapter();
export const newUuid = (): string => newUuidAdapter();
export const sleepMs = (ms: number): Promise<void> => sleepMsAdapter(ms);
export const stderrLog = (event: string, fields: Readonly<Record<string, string | number | boolean>>): void =>
  stderrLogAdapter(event, fields);
export const readCappedStream: ReadCappedStreamFn = (stream, maxBytes, label, onOverflow) =>
  readCappedStreamAdapter(stream, maxBytes, label, onOverflow);
export const fetchWithHardenedRedirects = (req: EgressFetchRequest): Promise<HttpTransportResponse> =>
  fetchWithHardenedRedirectsAdapter(req, { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter });
export const writeFileAtomic = (filePath: string, bytes: Uint8Array, opts?: { readonly mode?: number; readonly dirMode?: number }): void =>
  writeFileAtomicAdapter(filePath, bytes, opts);
export const writeConfinedFile = (rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: { readonly mode?: number }): void =>
  writeConfinedFileAdapter(rootDir, rawRelPath, bytes, opts);
export const readConfinedBytes = (rootDir: string, rawRelPath: string, maxBytes: number): Uint8Array =>
  readConfinedBytesAdapter(rootDir, rawRelPath, maxBytes);
export const walkSafeDir = (
  rootDir: string,
  opts?: { readonly skipDirs?: ReadonlySet<string>; readonly maxFiles?: number; readonly maxBytes?: number },
): readonly SourceArchiveEntry[] => walkSafeDirAdapter(rootDir, opts);
export const readOptionalFileText = (filePath: string): string | null => readOptionalFileTextAdapter(filePath);
export const readFileBytes = (filePath: string, maxBytes?: number): Uint8Array => readFileBytesAdapter(filePath, maxBytes);
export const fileExists = (filePath: string): boolean => fileExistsAdapter(filePath);
export const unlinkFile = (filePath: string): void => unlinkFileAdapter(filePath);
export const parseRegistryJson = (rawJson: string): RegistryJson => parseRegistryJsonCore(rawJson);
export const formatWebhookTarget = (baseTarget: string, partitionKey?: string): string => formatWebhookTargetCore(baseTarget, partitionKey);
export const extractWebhookFields: typeof extractWebhookFieldsCore = (rawBody, scopeKey, scopeKeyFrom, partitionKeyFrom, payloadMap) =>
  extractWebhookFieldsCore(rawBody, scopeKey, scopeKeyFrom, partitionKeyFrom, payloadMap);
export const deriveWebhookDedupKey = (resourceId: string, rawBody: string): string =>
  deriveWebhookDedupKeyCore(resourceId, {}, rawBody, rawBody, sha256HexAdapter);
export const withEngineDb = <T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: DbSession) => T): T =>
  withEngineDbAdapter(store, mode, fn);
