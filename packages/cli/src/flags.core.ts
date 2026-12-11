import { type OutputFormat, type Principal, UnimplementedError } from "@capcli/protocol";
import type { DyffrSyncAxis } from "@dyffr/cli";
import type { ParsedCommand } from "./surface.types";

export function rejectBannedFlagsCore(_argv: readonly string[]): void {
  throw new UnimplementedError("surface.rejectBannedFlags");
}

export function resolveOutputModeCore(
  _requested: OutputFormat | undefined,
  _principal: Principal,
  _isTty: boolean,
  _envVars: Readonly<Record<string, string | undefined>>,
): OutputFormat {
  throw new UnimplementedError("surface.resolveOutputMode");
}

export function parseSyncCliArgsCore(_argv: readonly string[], _isTty: boolean): DyffrSyncAxis {
  throw new UnimplementedError("surface.parseSyncCliArgs");
}

export function parseVerbCommandCore(_argv: readonly string[]): ParsedCommand {
  throw new UnimplementedError("surface.parseVerb");
}
