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

export interface RemoteClientContext {
  readonly workspaceDir: string;
  readonly isTty: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
}

export interface RpcTlsFlagOptions {
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly ca?: string | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}
