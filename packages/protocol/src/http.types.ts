export interface RawHttpRequest {
  readonly method: string;
  readonly target: string;
  readonly path: string;
  readonly version: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface HttpResponseShape<TBody> {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: TBody | undefined;
}

export type RawHttpResponse = HttpResponseShape<string | Uint8Array>;

export type RawHttpParseResult =
  | { readonly kind: "incomplete"; readonly expectContinue: boolean }
  | { readonly kind: "error"; readonly status: number; readonly message: string }
  | { readonly kind: "request"; readonly request: RawHttpRequest };

export interface TlsConfig {
  readonly ca?: string | undefined;
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly reject_unauthorized?: boolean | undefined;
}

export interface TlsOptions extends Omit<TlsConfig, "cert" | "key"> {
  readonly cert: string;
  readonly key: string;
  readonly request_cert?: boolean | undefined;
}

export interface MetricsAuthOptions {
  readonly metrics_token?: string | undefined;
}

export interface TlsLabels {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

export interface RawHttpServerOptions {
  readonly hostname: string;
  readonly port: number;
  readonly maxBodyBytes: number;
  readonly tls?: TlsOptions | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly maxConnections?: number | undefined;
}

export interface RawHttpServerHandle {
  readonly hostname: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

export type RawHttpHandler = (req: RawHttpRequest, serverPort: number) => Promise<RawHttpResponse>;
export type RawHttpErrorFormatter = (status: number, message: string) => RawHttpResponse;

export interface RawHttpServerDeps {
  readonly parse: (bytes: Uint8Array, maxBodyBytes: number) => RawHttpParseResult;
  readonly format: (res: RawHttpResponse, omitBody: boolean) => Uint8Array;
}

export interface WritableSocket {
  readonly write: (data: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
}
