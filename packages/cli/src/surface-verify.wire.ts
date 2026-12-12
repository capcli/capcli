import type { VerifyReport } from "@capcli/governance";
import { type RegistryJson, createCapcliError } from "@capcli/protocol";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
  const expected = renderSkillMdCore(report.registry);
  const lineCount = expected.trimEnd().split("\n").length;
  if (lineCount > 30) throw createCapcliError("E_CONTRACT_VIOLATION", `SKILL.md exceeds 30 lines (${lineCount})`, "engine", lineCount, 30);
  const onDisk = actualSkillMd.length > 0 ? actualSkillMd : (readOptionalTextFileAdapter(`${workspaceDir}/SKILL.md`) ?? "");
  return checkSkillDriftCore(onDisk, expected);
}
