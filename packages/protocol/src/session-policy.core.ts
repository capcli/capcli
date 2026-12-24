import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import type { Principal } from "./wire.types.js";

function isAgentHarnessVar(key: string, val: string | undefined): boolean {
  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
}
export function isAgentHarnessEnv(envVars: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
}
export function resolveEffectiveTty(isTty: boolean, principal: Principal, envVars: Readonly<Record<string, string | undefined>>): boolean {
  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm && !isAgentHarnessEnv(envVars);
}
const SESSION_ID_RE = /^[A-Za-z0-9._:@/-]+$/;
export function resolveSessionId(
  explicitSession: string | undefined,
  envVars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
      culprit: "caller",
      measured: candidate.length,
      ceiling: FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    });
  }
  if (!SESSION_ID_RE.test(candidate)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "session id contains disallowed characters",
      culprit: "caller",
    });
  }
  return candidate;
}
