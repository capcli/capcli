import { assertMirrorUri, didYouMean, normalizeBindAddr, normalizeRpcAddr, suggestionSuffix } from "@capcli/client";
import {
  type CapcliVerb,
  type CliFlagSpec,
  type RegistryViewEntry,
  createCapcliError,
  findCliFlagSpec,
  universalFlagAllowed,
  validateCliFlagValue,
} from "@capcli/protocol";

export const MAX_BUDGET_TOKENS: number = findCliFlagSpec("query", "--budget")?.max ?? 0;
export const MAX_TURN_BUDGET: number = findCliFlagSpec("permit", "--turn-budget")?.max ?? 0;
export const MAX_LIMIT_ROWS: number = findCliFlagSpec("inspect", "--limit")?.max ?? 0;

export const didYouMeanCore = (...args: Parameters<typeof didYouMean>): ReturnType<typeof didYouMean> => didYouMean(...args);
export const suggestionSuffixCore = (...args: Parameters<typeof suggestionSuffix>): ReturnType<typeof suggestionSuffix> =>
  suggestionSuffix(...args);
export const universalFlagAllowedCore = (...args: Parameters<typeof universalFlagAllowed>): ReturnType<typeof universalFlagAllowed> =>
  universalFlagAllowed(...args);
export const normalizeRpcAddrCore = (...args: Parameters<typeof normalizeRpcAddr>): ReturnType<typeof normalizeRpcAddr> =>
  normalizeRpcAddr(...args);
export const normalizeBindAddrCore = (...args: Parameters<typeof normalizeBindAddr>): ReturnType<typeof normalizeBindAddr> =>
  normalizeBindAddr(...args);
export const assertMirrorUriCore = (...args: Parameters<typeof assertMirrorUri>): ReturnType<typeof assertMirrorUri> =>
  assertMirrorUri(...args);

const RIGHT_RE =
  /^(verify|apply|blob:put|(emit|io):[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*|\.\*)?|(emit|io|view|approve):\*|view:([a-z][a-z0-9_]*|resource:[a-z][a-z0-9_]*)|approve:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*)$/;

export function assertRightGrammarCore(right: string): void {
  if (!RIGHT_RE.test(right))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid right ${JSON.stringify(right)}; expected verify, apply, blob:put, emit:<cell>.<msg|*>, io:<resource>.<op>, view:<view>, view:resource:<id>, or approve:<name>[.<name>]; bare * is root-only and not grantable`,
      "caller",
    );
}

const specForFlag = (flag: string): CliFlagSpec => {
  const verbs: readonly CapcliVerb[] = ["status", "inspect", "query", "emit", "init", "verify"];
  const spec = verbs.reduce<CliFlagSpec | undefined>((found, verb) => found ?? findCliFlagSpec(verb, flag), undefined);
  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown flag ${flag}`, "caller");
  return spec;
};

export function assertSyncTokenCore(flag: string, raw: string): void {
  validateCliFlagValue(specForFlag(flag), raw);
}

export function assertAfterCursorCore(raw: string): void {
  validateCliFlagValue(specForFlag("--after"), raw);
}

export function parseAfterCursorCore(
  viewId: string,
  entry: RegistryViewEntry,
  after: string | undefined,
): { readonly key: string | undefined; readonly priority: number | undefined } {
  if (after === undefined) return { key: undefined, priority: undefined };
  assertAfterCursorCore(after);
  if (entry.priority_col !== undefined) {
    const match = /^(-?\d+(?:\.\d+)?):(.+)$/.exec(after);
    if (match === null)
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `invalid --after cursor ${JSON.stringify(after)} for priority view ${viewId}; expected the next_cursor value from a prior page (<${entry.priority_col}>:<${entry.key_col}>)`,
        "caller",
      );
    return { key: match[2], priority: Number(match[1]) };
  }
  const keyCol = entry.columns.find((col) => col.name === entry.key_col);
  if (keyCol !== undefined && (keyCol.type === "int" || keyCol.type === "number") && !/^-?\d+(?:\.\d+)?$/.test(after))
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `invalid --after cursor ${JSON.stringify(after)} for view ${viewId}; expected a numeric ${entry.key_col} next_cursor from a prior page`,
      "caller",
    );
  return { key: after, priority: undefined };
}

export function assertBudgetCore(raw: number): void {
  validateCliFlagValue(specForFlag("--budget"), raw);
}

export function assertLimitCore(raw: number): void {
  validateCliFlagValue(specForFlag("--limit"), raw);
}

export function assertCellIdCore(flag: string, raw: string): void {
  const spec = specForFlag("--slice");
  validateCliFlagValue({ ...spec, cliFlag: flag }, raw);
}

export function assertFieldsKnownCore(viewId: string, fields: readonly string[] | undefined, entry: RegistryViewEntry): void {
  if (fields === undefined) return;
  const columns = new Set(entry.columns.map((col) => col.name));
  for (const field of fields) {
    if (!columns.has(field))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `unknown --fields field ${JSON.stringify(field)} for view ${viewId}; valid fields: ${[...columns].join(", ")}`,
        "caller",
      );
  }
}
