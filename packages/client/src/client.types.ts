import type {
  CapcliVerb,
  JcsObject,
  JcsValue,
  OutputFormat,
  ParsedCommand,
  TransportApp as ProtocolTransportApp,
  TlsConfig,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";

export type TransportApp = ProtocolTransportApp<TransportInvocationInput, TransportProgressEvent>;

export type BlobPutResult = { readonly data: JcsObject; readonly state_modified: boolean; readonly next_command: string };

export interface RemoteClientContext {
  readonly workspace_dir: string;
  readonly is_tty: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly endpoint?: string | undefined;
  readonly permit_token?: string | undefined;
}

export interface RpcTlsFlagOptions extends TlsConfig {
  readonly allow_plaintext_nonloopback?: boolean | undefined;
}

export type McpHttpAddr = { readonly hostname: string; readonly port: number };

export type McpHttpOptions = {
  readonly port?: number | undefined;
  readonly hostname?: string | undefined;
  readonly path?: string | undefined;
};

export interface McpHttpServerHandle {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

export type TransportAuthOptions = {
  readonly auth_header?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
};

export interface ServeMcpOptions extends McpHttpOptions, TransportAuthOptions {
  readonly transport?: "stdio" | "http" | undefined;
}

export type RpcInvokeOptions = { readonly timeout_ms?: number | undefined; readonly wait_deadline?: boolean | undefined };

export interface ClientInvocation {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly wire_args: Readonly<Record<string, JcsValue>>;
  readonly format?: OutputFormat | undefined;
  readonly permit_token?: string | undefined;
  readonly headers: Readonly<Record<string, string>>;
  readonly command: ParsedCommand;
  readonly transport?: TransportInvocationInput | undefined;
}

export type ArgvAction =
  | {
      readonly kind: "help";
      readonly verb?: CapcliVerb | undefined;
      readonly format?: OutputFormat | undefined;
      readonly budget?: number | undefined;
      readonly after?: string | undefined;
    }
  | { readonly kind: "version"; readonly format?: OutputFormat | undefined }
  | { readonly kind: "run"; readonly invocation: ClientInvocation };

export interface ShellDispatch {
  readonly invocation: ClientInvocation;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly permit_token: string | undefined;
  readonly effective_tty: boolean;
  readonly headers: Readonly<Record<string, string>>;
}
