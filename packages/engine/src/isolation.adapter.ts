import { existsSync, readFileSync, statSync } from "node:fs";
import { CapcliDomainError, type Culprit, type DiagnosticCode, type IsolationLevel } from "@capcli/protocol";

export function detectIsolationLevelAdapter(dbPath: string): IsolationLevel {
  if (process.env["CAPCLI_CONFINED"] === "1" || existsSync("/.dockerenv")) return "host-confined";
  try {
    if (existsSync("/proc/1/cgroup") && /(docker|containerd|kubepods|lxc)/.test(readFileSync("/proc/1/cgroup", "utf8"))) {
      return "host-confined";
    }
    if (typeof process.getuid === "function" && existsSync(dbPath) && statSync(dbPath).uid !== process.getuid()) {
      return "host-confined";
    }
  } catch (err) {
    if (errCodeOf(err instanceof Error ? err : null) !== "ENOENT") return "host-confined";
  }
  return "cooperative";
}

export interface FaultInfo {
  readonly code: DiagnosticCode;
  readonly culprit: Culprit;
  readonly reason: string;
  readonly domainError: CapcliDomainError | null;
}

export function extractFaultInfoAdapter(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return {
    code: "E_WORKER_CRASH",
    culprit: "cell",
    reason: err instanceof Error ? err.message : String(err),
    domainError: null,
  };
}

const errCodeOf = (err: object | null | undefined): string | null => {
  if (err === null || err === undefined) return null;
  const value = Object.getOwnPropertyDescriptor(err, "code")?.value;
  return typeof value === "string" ? value : null;
};
