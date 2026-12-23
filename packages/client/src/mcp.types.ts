export interface McpHttpAddr {
  readonly hostname: string;
  readonly port: number;
}

export interface McpHttpOptions {
  readonly port?: number | undefined;
  readonly hostname?: string | undefined;
  readonly path?: string | undefined;
}

export interface McpHttpServerHandle {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

export interface ServeMcpOptions {
  readonly transport?: "stdio" | "http" | undefined;
  readonly port?: number | undefined;
  readonly hostname?: string | undefined;
  readonly path?: string | undefined;
  readonly authHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}
