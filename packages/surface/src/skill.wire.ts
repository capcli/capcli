import type { RegistryJson } from "@capcli/protocol";
import { writeSkillMdFile } from "./skill.adapter.js";
import { renderSkillMd } from "./skill.core.js";

export function syncSkillMd(workspaceDir: string, registry?: RegistryJson | null): void {
  writeSkillMdFile(workspaceDir, renderSkillMd(registry));
}
