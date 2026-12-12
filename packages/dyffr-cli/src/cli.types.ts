export interface ServeCliOptions {
  readonly argv: readonly string[];
  readonly isTty: boolean;
  readonly authHeader?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export type CliExitCode = 0 | 1 | 4 | 5 | 6;
