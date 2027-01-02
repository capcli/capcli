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
  readonly max_body_bytes: number;
  readonly tls?: TlsOptions | undefined;
  readonly idle_timeout_ms?: number | undefined;
  readonly max_connections?: number | undefined;
}

export interface RawHttpServerHandle {
  readonly hostname: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

export type RawHttpHandler = (req: RawHttpRequest, serverPort: number) => Promise<RawHttpResponse>;
export type RawHttpErrorFormatter = (status: number, message: string) => RawHttpResponse;

export interface WireServerHandle {
  readonly stop: () => Promise<void>;
}

export interface WireQuarantineSleep<TEntry> {
  readonly append_quarantine: (entry: TEntry) => Promise<void>;
  readonly count_quarantine: () => Promise<number>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface WireTransport extends WireQuarantineSleep<string> {
  readonly request: (frame: Uint8Array) => Promise<Uint8Array>;
  readonly serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>) => Promise<WireServerHandle>;
  readonly load_cursor: () => Promise<string | null>;
  readonly save_cursor_atomic: (text: string) => Promise<void>;
  readonly token?: string | undefined;
  readonly compare_token?: ((expected: string, presented: string) => boolean) | undefined;
}
