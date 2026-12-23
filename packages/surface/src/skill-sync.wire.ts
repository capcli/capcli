import type { RegistryJson } from "@capcli/protocol";
import { writeTextFile } from "@capcli/runtime";
import { SKILL_MD_FILE } from "./skill.core.js";
import { renderSkillMd } from "./skill.core.js";

export function syncSkillMd(workspaceDir: string, registry?: RegistryJson | null): void {
  writeTextFile(`${workspaceDir}/${SKILL_MD_FILE}`, renderSkillMd(registry));
}
