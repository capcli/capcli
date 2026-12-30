import type { TlsConfig } from "@capcli/protocol";

export interface RemoteClientContext {
  readonly workspaceDir: string;
  readonly isTty: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
}

export interface RpcTlsFlagOptions extends TlsConfig {
  readonly allow_plaintext_nonloopback?: boolean | undefined;
}
