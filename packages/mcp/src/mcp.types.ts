import type { JcsObject } from "@capcli/protocol";

export type McpTransport = "stdio" | "http";

export interface McpSyncArguments {
  readonly since?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly if_state?: string | undefined;
}

export interface McpSyncToolArguments {
  readonly _sync?: McpSyncArguments | undefined;
}

export interface McpToolMeta {
  readonly exit_code: number;
  readonly state_modified: boolean;
  readonly diagnostic?: JcsObject | undefined;
  readonly affordances?: readonly string[] | undefined;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpCallToolResult {
  readonly content: readonly McpTextContent[];
  readonly isError?: boolean | undefined;
  readonly _meta?: McpToolMeta | undefined;
}

export interface ServeMcpOptions {
  readonly transport?: McpTransport | undefined;
  readonly httpPort?: number | undefined;
  readonly httpHost?: string | undefined;
}

export interface McpHttpServerHandle {
  readonly endpoint: string;
  readonly transport: McpTransport;
  readonly stop: () => Promise<void>;
}
