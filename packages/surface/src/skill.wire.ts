import { type RegistryJson, SKILL_MD_FILE } from "@capcli/protocol";
import { readOptionalTextFile, writeTextFile } from "@capcli/runtime";
import { renderSkillMd } from "./skill.core.js";

const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/${SKILL_MD_FILE}`;

export function readSkillMdFile(workspaceDir: string): string | undefined {
  return readOptionalTextFile(skillMdPath(workspaceDir)) ?? undefined;
}

export function syncSkillMd(workspaceDir: string, registry?: RegistryJson | null): void {
  writeTextFile(skillMdPath(workspaceDir), renderSkillMd(registry));
}
