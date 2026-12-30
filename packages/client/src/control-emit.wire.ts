import {
  CAPCLI_VERSION,
  type CapcliVerb,
  EXIT_CODES,
  type ExitCode,
  type OutputFormat,
  type VerbResult,
  assertTokenCage,
  pageHelpTextCore,
  pickJsonField,
  utf8Bytes,
} from "@capcli/protocol";
import { wireStr } from "@capcli/protocol";
import { newTraceId, stringWidth, writeConfinedClientFile } from "@capcli/runtime";
import type { ShellInvocation } from "./cli-parse.core.js";
import { formatControlResult } from "./format.core.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { writePrimaryFrame, writeStderrError } from "./stdio.wire.js";

export function emitVersion(format: OutputFormat | undefined): ExitCode {
  writePrimaryFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

export function emitHelp(
  helpText: (verb: CapcliVerb | undefined) => string,
  verb: CapcliVerb | undefined,
  format: OutputFormat | undefined,
  wireArgs: Readonly<Record<string, unknown>> = {},
): ExitCode {
  const budget = typeof wireArgs["budget"] === "number" ? wireArgs["budget"] : undefined;
  const after = typeof wireArgs["after"] === "string" ? wireArgs["after"] : undefined;
  if (budget === undefined && after === undefined) {
    const text = helpText(verb);
    writePrimaryFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
    return EXIT_CODES.OK;
  }
  const page = pageHelpTextCore(helpText(verb), after, budget);
  writePrimaryFrame(
    format === "json"
      ? JSON.stringify({
          verb: verb ?? null,
          help: page.text,
          help_offset: page.offset,
          help_next_offset: page.nextOffset,
          help_total_lines: page.totalLines,
        })
      : page.text,
  );
  return EXIT_CODES.OK;
}

export function handleShellFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writePrimaryFrame(mapped.frame.json);
    return mapped.exitCode;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writePrimaryFrame(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrError(mapped.error);
  return mapped.exitCode;
}

export const okVerbResult = (
  verb: VerbResult["verb"],
  data: VerbResult["data"],
  stateModified: boolean,
  nextCommand: string,
): VerbResult => ({ ok: true, verb, stateModified, data, nextCommand });

export interface ControlEmitSpec {
  readonly shell: ShellInvocation;
  readonly workspaceDir: string;
  readonly effectiveTty: boolean;
  readonly suppress: boolean;
}

export function emitControlResult(result: VerbResult, spec: ControlEmitSpec): ExitCode {
  const pick = wireStr(spec.shell.wireArgs, "pick");
  const out = wireStr(spec.shell.wireArgs, "out");
  const quiet = spec.shell.wireArgs["quiet"] === true;
  const noColor = spec.shell.wireArgs["no_color"] === true;
  const picked = pick !== undefined ? { picked: pickJsonField(result.data, pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (out !== undefined) writeConfinedClientFile(out, utf8Bytes(jsonText), spec.workspaceDir);
  if (!quiet && !spec.suppress) {
    const isJson = spec.shell.format === "json";
    if (out !== undefined) {
      writePrimaryFrame(isJson ? JSON.stringify({ out }) : `out=${JSON.stringify(out)}`);
    } else {
      if (isJson) assertTokenCage("json", utf8Bytes(jsonText).byteLength);
      writePrimaryFrame(
        isJson
          ? jsonText
          : formatControlResult({ ...result, data: picked }, spec.effectiveTty && spec.shell.format !== "compact" && !noColor, stringWidth),
      );
    }
  }
  return result.ok ? EXIT_CODES.OK : result.failure.exitCode;
}
