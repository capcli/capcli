export interface ServeMcpOptions {
  readonly transport?: "stdio" | "http" | undefined;
  readonly addr?: string | undefined;
}

export interface McpHttpServerHandle {
  readonly addr: string;
  readonly stop: () => Promise<void>;
}
