import type { ServerConfig } from "./system.types.js";

export type InitProfileName = "minimal" | "knowledge-graph" | "observability";

export type TemplateServerSpec = Pick<
  ServerConfig,
  "id" | "bin_sha256" | "read_after_write" | "max_restart_attempts" | "max_mem_mb" | "env"
> & {
  readonly kind: "view" | "sink";
  readonly bin: string;
};

export interface InitTemplateManifest {
  readonly version: 1;
  readonly name: string;
  readonly description: string;
  readonly view_providers?: readonly string[] | undefined;
  readonly files: readonly string[];
  readonly files_sha256?: Readonly<Record<string, string>> | undefined;
  readonly servers?: readonly TemplateServerSpec[] | undefined;
}
