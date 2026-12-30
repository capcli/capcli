import {
  type CapcliVerb,
  type CliFlagSpec,
  DiagCode,
  type ViewSpec,
  createCapcliError,
  findCliFlagSpec,
  parseKeysetCursor,
  validateCliFlagValueCore,
} from "@capcli/protocol";

const RIGHT_RE =
  /^(verify|apply|blob:put|bundle:swap|(emit|io):[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*|\.\*)?|(emit|io|view|approve):\*|view:([a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?|resource:[a-z][a-z0-9_]*)|outbox:claim:[a-z][a-z0-9_]*|approve:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*)$/;

export function assertRightGrammarCore(right: string): void {
  if (!RIGHT_RE.test(right))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid right ${JSON.stringify(right)}; expected verify, apply, blob:put, bundle:swap, emit:<cell>.<msg|*>, io:<resource>.<op>, view:<view>, view:<provider>.<view>, view:journal, view:resource:<id>, outbox:claim:<resource>, or approve:<name>[.<name>]; bare * is root-only and not grantable`,
      culprit: "caller",
    });
}

const specForFlag = (flag: string): CliFlagSpec => {
  const verbs: readonly CapcliVerb[] = ["status", "inspect", "query", "emit", "init", "verify"];
  const spec = verbs.reduce<CliFlagSpec | undefined>((found, verb) => found ?? findCliFlagSpec(verb, flag), undefined);
  if (spec === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown flag ${flag}`, culprit: "caller" });
  return spec;
};

function assertAfterCursorCore(raw: string): void {
  validateCliFlagValueCore(specForFlag("--after"), raw);
}

export function parseAfterCursorCore(
  viewId: string,
  entry: ViewSpec,
  after: string | undefined,
): { readonly key: string | undefined; readonly priority: number | undefined } {
  if (after === undefined) return { key: undefined, priority: undefined };
  assertAfterCursorCore(after);
  if (entry.priority_col !== undefined) {
    const cursor = parseKeysetCursor(after);
    if (cursor === null || cursor.priority === null || cursor.key.length === 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid --after cursor ${JSON.stringify(after)} for priority view ${viewId}; expected the next_cursor value from a prior page (<${entry.priority_col}>:<${entry.key_col}>)`,
        culprit: "caller",
      });
    return { key: cursor.key, priority: cursor.priority };
  }
  const keyCol = entry.columns.find((col) => col.name === entry.key_col);
  if (keyCol !== undefined && (keyCol.type === "int" || keyCol.type === "number") && !/^-?\d+(?:\.\d+)?$/.test(after))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid --after cursor ${JSON.stringify(after)} for view ${viewId}; expected a numeric ${entry.key_col} next_cursor from a prior page`,
      culprit: "caller",
    });
  return { key: after, priority: undefined };
}

export function assertBudgetCore(raw: number): void {
  validateCliFlagValueCore(specForFlag("--budget"), raw);
}

export function assertLimitCore(raw: number): void {
  validateCliFlagValueCore(specForFlag("--limit"), raw);
}

export function assertFieldsKnownCore(viewId: string, fields: readonly string[] | undefined, entry: ViewSpec): void {
  if (fields === undefined) return;
  const columns = new Set(entry.columns.map((col) => col.name));
  for (const field of fields) {
    if (!columns.has(field))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown --fields field ${JSON.stringify(field)} for view ${viewId}; valid fields: ${[...columns].join(", ")}`,
        culprit: "caller",
      });
  }
}
