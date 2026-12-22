import {
  acceptedFlagsForVerbCore,
  coerceCliFlagValueCore,
  didYouMeanCore,
  findCliFlagSpecCore,
  resolveEmitPositionalsCore,
  specAppliesToVerbCore,
  suggestionSuffixCore,
  universalFlagAllowedCore,
  validateUpTlsCore,
} from "./commands.core.js";
import { isOutputFormatCore, resolveCommandSpecCore } from "./commands.core.js";
import { optEnumCore, optNumCore, optPlainObjCore, optStrCore, reqBoolCore, reqEnumCore } from "./decode.core.js";
import { reqNonEmptyStrCore, reqNonNegIntCore, reqNumCore, reqPlainObjCore, reqPosIntCore } from "./decode.core.js";
import { reqStrArrCore, reqStrCore } from "./decode.core.js";
import type { CapcliDomainError } from "./diagnostics.types.js";
import { createCapcliErrorCore, createDiagnosticCore, createNoActiveBundleErrorCore } from "./errors.core.js";
import { findDiagnosticCodeCore, getDiagnosticExitCodeCore, isDiagnosticCodeCore } from "./errors.core.js";
import { validateCliFlagValueCore } from "./flag-validate.core.js";
import { assertStrictJcsCore, canonicalizeJcsCore, deriveTurnUuid, isJcsObjectCore } from "./jcs.core.js";
import { isValidJcsValueCore, parseJcsCore, parseJcsTrustedCore } from "./jcs.core.js";
import { assertBundleSha64Core, assertEntityIdCore, assertFieldPathCore, assertSafeRelativePathCore } from "./primitives.core.js";
import { assertSha256HexCore, assertSnapshotIdCore, cmpLexCore, extractErrCodeCore, hasCtrlCharCore } from "./primitives.core.js";
import { hasOwnCore, isEndpointRefCore, isPlainObjectCore, isVaultRefCore, pickOneOfCore } from "./primitives.core.js";
import type { CapcliVerb, CliCommandSpec, CliFlagSpec } from "./protocol.types.js";
import type { EndpointRef, VaultRef } from "./resource.types.js";
import type { IoResSchemaResolver } from "./schema-validate.core.js";
import { validateSchemaNodeCore } from "./schema-validate.core.js";
import type { SchemaNode } from "./schema.types.js";
import { stripUndefinedCore } from "./validators.core.js";
import { validateVerbArgsCore } from "./verb-args.core.js";
import type { Culprit, Diagnostic, DiagnosticCode, ExitCode, JcsObject, JcsValue, SourceSpan } from "./wire.types.js";

export function coerceCliFlagValue(spec: CliFlagSpec, raw: JcsValue | undefined): JcsValue | undefined {
  return coerceCliFlagValueCore(spec, raw);
}
export function findCliFlagSpec(verb: CapcliVerb, flagName: string): CliFlagSpec | undefined {
  return findCliFlagSpecCore(verb, flagName);
}
export function isOutputFormat(value: JcsValue | undefined): value is "compact" | "json" | "human" {
  return isOutputFormatCore(value);
}
export function resolveCommandSpec(verb: string | undefined): CliCommandSpec | undefined {
  return resolveCommandSpecCore(verb);
}
export const validateCliFlagValue = (spec: CliFlagSpec, raw: JcsValue, verb?: CapcliVerb): JcsValue =>
  validateCliFlagValueCore(spec, raw, verb);
export const validateVerbArgs = (
  verb: CapcliVerb,
  positional: readonly string[],
  wire: JcsObject,
  opts?: { readonly allowMissingRequired?: boolean | undefined },
): void => validateVerbArgsCore(verb, positional, wire, opts);
export const validateUpTls = (wire: JcsObject): void => validateUpTlsCore(wire);
export const resolveEmitPositionals = (positional: readonly string[], wire: JcsObject): readonly string[] =>
  resolveEmitPositionalsCore(positional, wire);
export const specAppliesToVerb = (spec: CliFlagSpec, verb: CapcliVerb): boolean => specAppliesToVerbCore(spec, verb);
export const universalFlagAllowed = (flag: string, verb: CapcliVerb): boolean => universalFlagAllowedCore(flag, verb);
export const acceptedFlagsForVerb = (verb: CapcliVerb): readonly string[] => acceptedFlagsForVerbCore(verb);
export const didYouMean = (input: string, candidates: readonly string[]): string | undefined => didYouMeanCore(input, candidates);
export const suggestionSuffix = (input: string, candidates: readonly string[]): string => suggestionSuffixCore(input, candidates);
export function createCapcliError(
  code: DiagnosticCode,
  remedy: string,
  culprit?: Culprit,
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
): CapcliDomainError {
  return createCapcliErrorCore(code, remedy, culprit, measured, ceiling, nextCommand, span, opId);
}
export function createDiagnostic(
  code: DiagnosticCode,
  remedy: string,
  culprit?: Culprit,
  measured?: number,
  ceiling?: number,
  nextCommand?: string,
  span?: SourceSpan,
  opId?: string,
): Diagnostic {
  return createDiagnosticCore(code, remedy, culprit, measured, ceiling, nextCommand, span, opId);
}

export function createNoActiveBundleError(context: string): CapcliDomainError {
  return createNoActiveBundleErrorCore(context);
}

export function findDiagnosticCode(raw: string): DiagnosticCode | undefined {
  return findDiagnosticCodeCore(raw);
}

export function getDiagnosticExitCode(code: DiagnosticCode): ExitCode {
  return getDiagnosticExitCodeCore(code);
}

export function isDiagnosticCode(raw: string): raw is DiagnosticCode {
  return isDiagnosticCodeCore(raw);
}

export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
  return optEnumCore(rec, key, values);
}

export function optNum(rec: JcsObject, key: string): number | undefined {
  return optNumCore(rec, key);
}

export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
  return optPlainObjCore(rec, key);
}

export function optStr(rec: JcsObject, key: string): string | undefined {
  return optStrCore(rec, key);
}

export function reqBool(rec: JcsObject, key: string): boolean {
  return reqBoolCore(rec, key);
}

export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
  return reqEnumCore(rec, key, values);
}

export function reqNonEmptyStr(rec: JcsObject, key: string): string {
  return reqNonEmptyStrCore(rec, key);
}

export function reqNonNegInt(rec: JcsObject, key: string): number {
  return reqNonNegIntCore(rec, key);
}

export function reqNum(rec: JcsObject, key: string): number {
  return reqNumCore(rec, key);
}

export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
  return reqPlainObjCore(rec, key);
}

export function reqPosInt(rec: JcsObject, key: string): number {
  return reqPosIntCore(rec, key);
}

export function reqStr(rec: JcsObject, key: string): string {
  return reqStrCore(rec, key);
}

export function reqStrArr(rec: JcsObject, key: string): readonly string[] {
  return reqStrArrCore(rec, key);
}

export function assertBundleSha64(digest: string, culprit?: "engine" | "cell" | "caller"): string {
  return assertBundleSha64Core(digest, culprit);
}

export function assertEntityId(value: string, label: string): string {
  return assertEntityIdCore(value, label);
}

export function assertFieldPath(value: string, label: string): string {
  return assertFieldPathCore(value, label);
}

export function assertSafeRelativePath(rawPath: string): string {
  return assertSafeRelativePathCore(rawPath);
}

export function assertSha256Hex(digest: string, culprit?: "engine" | "cell" | "caller"): string {
  return assertSha256HexCore(digest, culprit);
}

export function assertSnapshotId(value: string): string {
  return assertSnapshotIdCore(value);
}

export function cmpLex(a: string, b: string): number {
  return cmpLexCore(a, b);
}

export function extractErrCode(err: Error | object | string | number | boolean | null | undefined): string | undefined {
  return extractErrCodeCore(err);
}

export function hasCtrlChar(value: string): boolean {
  return hasCtrlCharCore(value);
}

export function hasOwn(obj: object, key: PropertyKey): boolean {
  return hasOwnCore(obj, key);
}

export function isEndpointRef(value: string): value is EndpointRef {
  return isEndpointRefCore(value);
}

export function isPlainObject(
  value: object | string | number | boolean | bigint | symbol | null | undefined,
): value is Readonly<Record<string, JcsValue>> {
  return isPlainObjectCore(value);
}

export function isVaultRef(value: string): value is VaultRef {
  return isVaultRefCore(value);
}

export function pickOneOf<T extends string>(values: readonly T[], raw: string): T | undefined {
  return pickOneOfCore(values, raw);
}

export function stripUndefined<T extends object>(obj: T): JcsObject {
  return stripUndefinedCore(obj);
}

export function assertStrictJcs(value: JcsValue | object): JcsValue {
  return assertStrictJcsCore(value);
}

export function canonicalizeJcs(value: JcsValue | object): string {
  return canonicalizeJcsCore(value);
}

export function deriveTurnUuidCore(permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string {
  return deriveTurnUuid(permitId, signalId, opSeq, sha256);
}

export function isJcsObject(value: JcsValue | object | undefined | null): value is JcsObject {
  return isJcsObjectCore(value);
}

export function isValidJcsValue(value: JcsValue | object | bigint | symbol, seen?: WeakSet<object>, depth?: number): value is JcsValue {
  return isValidJcsValueCore(value, seen, depth);
}

export function parseJcs(raw: string): JcsValue {
  return parseJcsCore(raw);
}

export function parseJcsTrusted(raw: string): JcsValue {
  return parseJcsTrustedCore(raw);
}

export function validateSchemaNode(node: SchemaNode, value: JcsValue, resolveIoRes?: IoResSchemaResolver): readonly string[] {
  return validateSchemaNodeCore(node, value, resolveIoRes);
}
