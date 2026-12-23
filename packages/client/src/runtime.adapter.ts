import { DyffrDomainError, type DyffrErrorDetails, ViewSigError } from "@dyffr/contracts";

export function extractErrorInfo(error: Error): {
  readonly err: Error | null;
  readonly message: string;
  readonly isViewSig: boolean;
  readonly dyffrError?:
    | {
        readonly code: string;
        readonly retryable: boolean;
        readonly details: DyffrErrorDetails;
      }
    | undefined;
} {
  const message = error.message;
  return {
    err: error,
    message,
    isViewSig: error instanceof ViewSigError,
    dyffrError: error instanceof DyffrDomainError ? { code: error.code, retryable: error.retryable, details: error.details } : undefined,
  };
}
