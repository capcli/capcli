import { SKILL_MD_FILE } from "@capcli/protocol";
import { readOptionalTextFile, writeTextFile } from "@capcli/runtime";

const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/${SKILL_MD_FILE}`;

export function writeSkillMdFile(workspaceDir: string, content: string): void {
  writeTextFile(skillMdPath(workspaceDir), content);
}

export function readSkillMdFile(workspaceDir: string): string | undefined {
  return readOptionalTextFile(skillMdPath(workspaceDir)) ?? undefined;
}
