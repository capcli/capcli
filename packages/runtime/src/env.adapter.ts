import { homedir, tmpdir } from "node:os";
import { DiagCode, createCapcliError } from "@capcli/protocol";

export function readEnvVar(name: string): string | undefined {
  return process.env[name];
}

export function readEnvMap(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function readEnvVarStrict(name: string, remedy: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${name} is set but empty; ${remedy}`, culprit: "caller" });
  return raw;
}

export function homeDir(): string {
  return homedir();
}

export function tempDir(): string {
  return tmpdir();
}
