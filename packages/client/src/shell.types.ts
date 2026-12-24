export interface RemoteClientContext {
  readonly workspaceDir: string;
  readonly isTty: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
}

export interface RpcTlsFlagOptions {
  readonly cert?: string | undefined;
  readonly key?: string | undefined;
  readonly ca?: string | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}
