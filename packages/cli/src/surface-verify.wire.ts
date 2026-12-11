import type { VerifyReport } from "@capcli/governance";
import type { RegistryJson } from "@capcli/protocol";
import { assertEnvelopeStableCore, buildCliEnvelopeCore } from "./envelope.core";
import { rejectBannedFlagsCore } from "./flags.core";
import { checkSkillDriftCore, renderSkillMdCore } from "./skill.core";

export function generateSkillMd(registry: RegistryJson | null): string {
  return renderSkillMdCore(registry);
}

export function verifySurfaceConformance(_workspaceDir: string, report: VerifyReport, actualSkillMd = ""): readonly string[] {
  rejectBannedFlagsCore([]);
  const envelope = buildCliEnvelopeCore(report.ok ? 0 : 2, false, report.bundle_sha256);
  assertEnvelopeStableCore(envelope, "json");
  return checkSkillDriftCore(actualSkillMd, renderSkillMdCore(report.registry));
}
