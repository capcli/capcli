import type { CapcliVerb, JcsObject, JcsValue, Principal } from "@capcli/protocol";
import type { TransportCommandSpec, TransportInvocationInput } from "@dyffr/contracts";
import { buildParsedCommandFromTransportCore } from "./dyffr-options.core";
import { assertJcsObjectCore, resolveStateDirCore } from "./dyffr.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { readEnvVarAdapter } from "./runtime.adapter";
import {
  assertTokenCageCore,
  buildTransportCommandsCore,
  isAgentHarnessEnvCore,
  pickJsonFieldCore,
  resolveEffectiveTtyCore,
  resolveMirrorUriCore,
  resolveSessionIdCore,
  utf8ByteLenCore,
} from "./surface-policy.core";
import type { ParsedCommand } from "./surface.types";
import { assertSafeIdentifierCore } from "./sync-cache.core";

export function buildTransportCommands(): readonly TransportCommandSpec[] {
  return buildTransportCommandsCore();
}

export function isAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
  return isAgentHarnessEnvCore(envVars);
}

export function resolveEffectiveTty(isTty: boolean, principal: Principal, envVars: Readonly<Record<string, string | undefined>>): boolean {
  return resolveEffectiveTtyCore(isTty, principal, envVars);
}

export function resolveSessionId(
  explicitSession: string | undefined,
  envVars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return resolveSessionIdCore(explicitSession, envVars);
}

export function assertTokenCage(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  assertTokenCageCore(kind, utf8Bytes);
}

export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
  return pickJsonFieldCore(data, pickPath);
}

export function utf8ByteLen(text: string): number {
  return utf8ByteLenCore(text);
}

export function buildParsedCommandFromTransport(verb: CapcliVerb, input: TransportInvocationInput): ParsedCommand {
  return buildParsedCommandFromTransportCore(verb, input);
}

export function assertSafeIdentifier(id: string): string {
  return assertSafeIdentifierCore(id);
}

export function assertJcsObject(value: JcsValue): JcsObject {
  return assertJcsObjectCore(value);
}

export function resolveStateDir(envStateDir: string | undefined, workspaceDir: string): string {
  return resolveStateDirCore(envStateDir, workspaceDir);
}

export function resolveWorkspaceMirror(workspaceDir: string, explicitMirror?: string): string | undefined {
  return resolveMirrorUriCore(
    explicitMirror,
    readEnvVarAdapter("CAPCLI_MIRROR"),
    readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`),
  );
}
