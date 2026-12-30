import type { Culprit, DiagnosticCode, DiagnosticDetailFields, SourceSpan } from "./wire.types.js";
export interface DiagnosticOptions extends DiagnosticDetailFields {
  readonly culprit?: Culprit | undefined;
  readonly nextCommand?: string | undefined;
  readonly span?: SourceSpan | undefined;
  readonly opId?: string | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly traceId?: string | undefined;
}

export type DiagnosticInput = { readonly code: DiagnosticCode; readonly remedy: string } & DiagnosticOptions;
