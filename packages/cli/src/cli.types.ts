import type { CapcliVerb, OutputFormat } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";

export interface ExtractedShellArgs {
  readonly passthroughArgv: readonly string[];
  readonly permitToken?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wireArgs: JsonObject;
  readonly format?: OutputFormat | undefined;
}
