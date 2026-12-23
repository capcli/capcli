import { CAPCLI_VERSION, type CapcliVerb, EXIT_CODES, type ExitCode, type OutputFormat, pickJsonField } from "@capcli/protocol";
import { utf8Bytes } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { writeConfinedClientFile } from "@capcli/runtime";
import { stringWidth } from "@capcli/runtime";
import { newTraceId } from "@capcli/runtime";
import type { FramePayload } from "@dyffr/contracts";
import { formatControlResult } from "./format.core.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import type { ExtractedShellArgs } from "./shell.types.js";
import { writePrimaryFrame, writeStderrError } from "./stdio.adapter.js";
import { assertTokenCage } from "./token-cage.core.js";

export function emitVersion(format: OutputFormat | undefined): ExitCode {
  writePrimaryFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

export function emitHelp(
  helpText: (verb: CapcliVerb | undefined) => string,
  verb: CapcliVerb | undefined,
  format: OutputFormat | undefined,
): ExitCode {
  const text = helpText(verb);
  writePrimaryFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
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

export interface ControlEmitSpec {
  readonly shell: ExtractedShellArgs;
  readonly workspaceDir: string;
  readonly effectiveTty: boolean;
  readonly pick: string | undefined;
  readonly out: string | undefined;
  readonly quiet: boolean;
  readonly noColor: boolean;
  readonly suppress: boolean;
}

export function emitControlResult(result: VerbResult<FramePayload> | VerbResult, spec: ControlEmitSpec): ExitCode {
  const picked = spec.pick !== undefined ? { picked: pickJsonField(result.data, spec.pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (spec.out !== undefined) writeConfinedClientFile(spec.out, utf8Bytes(jsonText), spec.workspaceDir);
  if (!spec.quiet && !spec.suppress) {
    const isJson = spec.shell.format === "json";
    if (spec.out !== undefined) {
      writePrimaryFrame(isJson ? JSON.stringify({ out: spec.out }) : `out=${JSON.stringify(spec.out)}`);
    } else {
      if (isJson) assertTokenCage("json", utf8Bytes(jsonText).byteLength);
      writePrimaryFrame(
        isJson
          ? jsonText
          : formatControlResult(
              { ...result, data: picked },
              spec.effectiveTty && spec.shell.format !== "compact" && !spec.noColor,
              stringWidth,
            ),
      );
    }
  }
  return EXIT_CODES.OK;
}
