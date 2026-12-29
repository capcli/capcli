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

export interface TransportAuthOptions {
  readonly authHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export interface ServeMcpOptions extends McpHttpOptions, TransportAuthOptions {
  readonly transport?: "stdio" | "http" | undefined;
}
