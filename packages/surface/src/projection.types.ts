import type { AuthenticatedPermit, InspectCellResult, JcsObject, PermitSummary } from "@capcli/protocol";

export type CoveragePermitInput = Pick<AuthenticatedPermit, "id" | "principal" | "taint" | "scope_key" | "rights">;

export type CellCoverageSummary = InspectCellResult["coverage"] & {
  readonly total: number;
  readonly perMessage: Readonly<Record<string, { readonly covered: boolean; readonly missing_right?: string }>>;
};

export interface DerivedRemedy {
  readonly remedy: string;
  readonly next_command: string;
}

export interface InspectPermitResult {
  readonly permit: PermitSummary;
}

export type InspectTargetResolution =
  | { readonly kind: "cell"; readonly cellId: string }
  | { readonly kind: "turn"; readonly turnId: string }
  | { readonly kind: "corr"; readonly corrId: string }
  | { readonly kind: "permit"; readonly permitId: string }
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "resource_meta"; readonly resourceId: string }
  | { readonly kind: "view_meta"; readonly viewId: string }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject };
