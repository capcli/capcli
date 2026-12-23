import { DiagCode, ENTITY_ID_RE, createCapcliError } from "@capcli/protocol";

export const fail = (msg: string): never => {
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg });
};

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : fail(`${label} must be non-empty`);

export const assertSafeEntityIdCore = (value: string, label: string): string =>
  ENTITY_ID_RE.test(assertNonEmptyCore(value, label)) ? value : fail(`invalid ${label} ${value}`);

export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : fail(`${label} must be a positive integer`);
