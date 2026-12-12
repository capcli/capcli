import type { VerifyReport } from "@capcli/governance";
import type { RegistryJson } from "@capcli/protocol";
import { rejectBannedFlagsCore } from "./flags.core";
import { assertTokenCageCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";
import { utf8ByteLenAdapter } from "./stdio.adapter";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
  rejectBannedFlagsCore(["--help", "--format", "compact"]);
  const expected = renderSkillMdCore(report.registry);
  assertTokenCageCore("json", utf8ByteLenAdapter(expected));
  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? expected);
  return checkSkillDriftCore(onDisk, expected);
}
