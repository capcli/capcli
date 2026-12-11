import { type RegistryJson, UnimplementedError } from "@capcli/protocol";

export function renderSkillMdCore(_registry: RegistryJson | null): string {
  throw new UnimplementedError("skill.renderMd");
}

export function checkSkillDriftCore(_actualSkillMd: string, _expectedSkillMd: string): readonly string[] {
  throw new UnimplementedError("skill.checkDrift");
}
