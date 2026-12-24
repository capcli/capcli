import { type RegistryViewParam, cmpLex } from "@capcli/protocol";
import type { ProvenSelect } from "./sql-ast.types.js";
import { sqlFail } from "./sql-lex.core.js";

export const parseViewDirectivesCore = (sqlText: string): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const line of sqlText.split("\n")) {
    const m = /^\s*--\s*@(cell|key|priority|optional|fence-cols)\s+([A-Za-z0-9_,]+)\s*$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
};

interface ResolvedDirectives {
  readonly fenceCols: readonly string[];
  readonly keyCol: string;
  readonly keyCell: string | undefined;
  readonly priorityCol: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params: readonly RegistryViewParam[];
}

const splitDirective = (value: string | undefined): readonly string[] => (value ?? "").split(",").filter((c) => c.length > 0);

export const resolveDirectivesCore = (
  viewId: string,
  proven: ProvenSelect,
  directives: Readonly<Record<string, string>>,
): ResolvedDirectives => {
  const colNames = new Set(proven.cols.map((c) => c.name));
  const assertCol = (directive: string, col: string): string =>
    colNames.has(col) ? col : sqlFail(viewId, `@${directive} column ${col} is not a view column (${[...colNames].join(",")})`);
  const directiveFence = splitDirective(directives["fence-cols"]).map((c) => assertCol("fence-cols", c));
  const fenceCols = directiveFence.length > 0 ? directiveFence : proven.cols.filter((c) => c.field_class === "semantic").map((c) => c.name);
  const keyCol = directives["key"] !== undefined ? assertCol("key", directives["key"]) : proven.keyCol;
  const priorityCol = directives["priority"] !== undefined ? assertCol("priority", directives["priority"]) : proven.priorityCol;
  const paramNames = new Set(proven.params.map((p) => p.name));
  const directiveOptional = splitDirective(directives["optional"]).map((p) =>
    paramNames.has(p) ? p : sqlFail(viewId, `@optional param ${p} is not a view param (${[...paramNames].join(",") || "none"})`),
  );
  const optionalParams = [...new Set([...proven.optionalParams, ...directiveOptional])].sort(cmpLex);
  const optionalSet = new Set(optionalParams);
  return {
    fenceCols,
    keyCol,
    keyCell: directives["cell"] ?? proven.keyCell,
    priorityCol: priorityCol ?? (proven.cols.some((c) => c.name === "priority") ? "priority" : undefined),
    optionalParams,
    params: proven.params.map((p) => ({ ...p, optional: optionalSet.has(p.name) })),
  };
};

export type { ResolvedDirectives };
