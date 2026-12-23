import type { Culprit, DiagnosticCode, SourceSpan } from "./wire.types.js";
export interface DiagnosticOptions {
  readonly culprit?: Culprit | undefined;
  readonly measured?: number | undefined;
  readonly ceiling?: number | undefined;
  readonly nextCommand?: string | undefined;
  readonly span?: SourceSpan | undefined;
  readonly opId?: string | undefined;
  readonly retryable?: boolean | undefined;
}

export type DiagnosticInput = { readonly code: DiagnosticCode; readonly remedy: string } & DiagnosticOptions;
