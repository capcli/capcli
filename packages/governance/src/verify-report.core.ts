import {
  CapcliDomainError,
  type Diagnostic,
  type DiagnosticCode,
  type StagedBundleArtifact,
  type VerifyReport,
  type VerifyStageResult,
  createDiagnostic,
} from "@capcli/protocol";

export function toStageDiagnosticCore(err: Error | string, fallbackCode: DiagnosticCode): Diagnostic {
  return err instanceof CapcliDomainError ? err.diagnostic : createDiagnostic({ code: fallbackCode, remedy: String(err), culprit: "cell" });
}
export const assembleVerifyReportCore = (
  staged: StagedBundleArtifact,
  stages: readonly VerifyStageResult[],
  inferredRights?: Readonly<Record<string, readonly string[]>>,
): VerifyReport => {
  const ok = stages.every((s) => s.ok);
  return {
    ok,
    bundle_sha256: staged.bundle_sha256,
    registry: staged.registry,
    contracts_dts: staged.contracts_dts,
    stages,
    ...(ok ? { staged_bundle: staged } : {}),
    ...(inferredRights !== undefined ? { inferred_rights: inferredRights } : {}),
  };
};
