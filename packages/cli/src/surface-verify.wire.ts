import type { VerifyReport } from "@capcli/governance";
import type { RegistryJson } from "@capcli/protocol";
import { rejectBannedFlagsCore } from "./flags.core";
import { assertTokenCageCore } from "./format.core";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
  rejectBannedFlagsCore(["--json", "--help", "--format", "compact"]);
  assertTokenCageCore("json", renderSkillMdCore(report.registry));
  const workspaceSkillMd = actualSkillMd.length > 0 ? actualSkillMd : renderSkillMdCore(report.registry);
  return checkSkillDriftCore(workspaceSkillMd, renderSkillMdCore(report.registry));
}
