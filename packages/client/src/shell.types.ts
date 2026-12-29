import type { TlsEnvValues } from "@capcli/runtime";

export interface RemoteClientContext {
  readonly workspaceDir: string;
  readonly isTty: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
}

export interface RpcTlsFlagOptions extends TlsEnvValues {
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}
