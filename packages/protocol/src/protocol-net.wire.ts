import { BUNDLE_FILE_RE, normalizeArchiveEntries } from "./archive.core.js";
import { stripBearerPrefixCore } from "./auth-header.core.js";
import { concatBytesCore, encodeBase64Pure } from "./bytes.core.js";
import type { CellConcurrency } from "./cell.types.js";
import type { CellMessageManifest, TransitionPair } from "./cell.types.js";
import { getDotPathCore } from "./dot-path.core.js";
import { extractPartitionKeyFromPayloadCore, parseCellRefCore, parseSignalTargetCore } from "./grammar.core.js";
import {
  parseTargetPrefixCore,
  rankApprovalGateMessageCore,
  resolveCellPartitionKeyCore,
  toPrefetchedViewsMapCore,
} from "./grammar.core.js";
import { parseRootConfig, parseSystemManifest } from "./manifest.core.js";
import { acceptedFlagsForVerb, didYouMean, suggestionSuffix, universalFlagAllowed, validateUpTls } from "./protocol-core.wire.js";
import type { CapcliVerb, SourceArchive, SourceArchiveEntry } from "./protocol.types.js";
import type { ResourceSpec } from "./resource.types.js";
import { assertSafeEgressUrl, isBlockedIp } from "./ssrf.core.js";
import type { CapcliRootConfig, SystemManifest } from "./system.types.js";
import { isLoopbackHostCore, parseBindAddr } from "./url.core.js";
import { validateResourceSpec } from "./validators.core.js";
import { decodePrecondition, decodeViewFence, decodeViewFenceWindow } from "./wire-decode.core.js";
import type { JcsObject, JcsValue, LookupResult, ParsedSignalTarget, PreconditionDecodeOpts } from "./wire.types.js";
import type { SignalPrecondition, TurnViewData, ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

export const STARTER_CONTRACTS_DTS: string = `export interface CellMessages {}

export interface CellStates {}

export interface TopicMessages {}

export interface IoOperations {}

export interface Views {}
`;

export function decodePreconditionCore(raw: JcsValue, label?: string, opts?: PreconditionDecodeOpts): SignalPrecondition {
  return decodePrecondition(raw, label, opts);
}

export function decodeViewFenceCore(raw: JcsValue, label?: string, opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return decodeViewFence(raw, label, opts);
}

export function decodeViewFenceWindowCore(raw: JcsValue, label?: string, opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return decodeViewFenceWindow(raw, label, opts);
}

export function getDotPath(root: JcsValue, pathExpr: string): LookupResult<JcsValue> {
  return getDotPathCore(root, pathExpr);
}

export function assertSafeEgressUrlCore(
  urlStr: string,
  opts: { readonly httpsOnly: boolean; readonly egressHosts?: readonly string[] },
): URL {
  return assertSafeEgressUrl(urlStr, opts);
}

export function isBlockedIpCore(rawIp: string): boolean {
  return isBlockedIp(rawIp);
}

export function parseBindAddrCore(
  rawAddr: string,
  opts?: { readonly allowZeroPort?: boolean; readonly allowHttps?: boolean },
): { readonly hostname: string; readonly port: number; readonly path: string; readonly protocol: "http" | "https" } {
  return parseBindAddr(rawAddr, opts);
}

export function isLoopbackHost(rawHostname: string): boolean {
  return isLoopbackHostCore(rawHostname);
}
export { BUNDLE_FILE_RE };

export function extractPartitionKeyFromPayload(concurrency: CellConcurrency, payload: JcsObject): string | undefined {
  return extractPartitionKeyFromPayloadCore(concurrency, payload);
}

export function parseCellRef(cellRef: string): { readonly cellId: string; readonly partitionKey?: string | undefined } {
  return parseCellRefCore(cellRef);
}

export function parseSignalTarget(target: string): ParsedSignalTarget {
  return parseSignalTargetCore(target);
}

export function parseTargetPrefix(target: string, knownMessages?: ReadonlySet<string>): ParsedSignalTarget {
  return parseTargetPrefixCore(target, knownMessages);
}

export function resolveCellPartitionKey(concurrency: CellConcurrency, payload: JcsValue, explicitKey?: string): string {
  return resolveCellPartitionKeyCore(concurrency, payload, explicitKey);
}

export function rankApprovalGateMessage(name: string, spec: CellMessageManifest, transitions: readonly TransitionPair[]): number {
  return rankApprovalGateMessageCore(name, spec, transitions);
}

export function toPrefetchedViewsMap(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
  sha256Hex: (text: string) => string,
  viewIds?: Readonly<Record<string, string>>,
): Readonly<Record<string, TurnViewData>> {
  return toPrefetchedViewsMapCore(prefetched, sha256Hex, viewIds);
}

export function stripBearerPrefix(header: string | undefined): string | undefined {
  return stripBearerPrefixCore(header);
}

export function parseRootConfigCore(rawJson: string | null): CapcliRootConfig | null {
  return parseRootConfig(rawJson);
}

export function parseSystemManifestCore(rawJson: string | null): SystemManifest {
  return parseSystemManifest(rawJson);
}

export function normalizeArchiveEntriesCore(entries: readonly SourceArchiveEntry[], sliceCell?: string): SourceArchive {
  return normalizeArchiveEntries(entries, sliceCell);
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  return concatBytesCore(chunks);
}

export function encodeBase64PureCore(bytes: Uint8Array): string {
  return encodeBase64Pure(bytes);
}

export function validateResourceSpecCore(resource: ResourceSpec): void {
  validateResourceSpec(resource);
}

export const didYouMeanCore = (input: string, candidates: readonly string[]): string | undefined => didYouMean(input, candidates);
export const suggestionSuffixCore = (input: string, candidates: readonly string[]): string => suggestionSuffix(input, candidates);
export const universalFlagAllowedCore = (flag: string, verb: CapcliVerb): boolean => universalFlagAllowed(flag, verb);
export const validateUpTlsCore = (wire: JcsObject): void => validateUpTls(wire);
export const acceptedFlagsForVerbCore = (verb: CapcliVerb): readonly string[] => acceptedFlagsForVerb(verb);
