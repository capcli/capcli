import { readOptionalTextFile, writeTextFile } from "@capcli/runtime";

export const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/SKILL.md`;

export function writeSkillMdFile(workspaceDir: string, content: string): void {
  writeTextFile(skillMdPath(workspaceDir), content);
}

export function readSkillMdFile(workspaceDir: string): string | undefined {
  return readOptionalTextFile(skillMdPath(workspaceDir)) ?? undefined;
}
