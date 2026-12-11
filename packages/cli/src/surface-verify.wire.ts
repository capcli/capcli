import type { VerifyReport } from "@capcli/governance";
import type { RegistryJson } from "@capcli/protocol";
import { assertEnvelopeStableCore } from "./envelope.core";
import { rejectBannedFlagsCore } from "./flags.core";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport): readonly string[] {
  rejectBannedFlagsCore([]);
  assertEnvelopeStableCore({ exit_code: report.ok ? 0 : 2, state_modified: false, data: report.bundle_sha256, affordances: [] }, "json");
  return checkSkillDriftCore(workspaceDir, renderSkillMdCore(report.registry));
}
