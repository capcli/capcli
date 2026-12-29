import type { SqlScalar } from "@capcli/protocol";

interface SqlClauseSet {
  readonly clauses: readonly string[];
  readonly params: readonly SqlScalar[];
}

export const withScopeClauseCore = (clauses: readonly string[], params: readonly SqlScalar[], scopeKey: string): SqlClauseSet =>
  scopeKey === "*" ? { clauses, params } : { clauses: [...clauses, "scope_key = ?"], params: [...params, scopeKey] };

export const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");

export const inFilterClauseCore = (column: string, values: readonly string[] | undefined, includeEmpty = false): SqlClauseSet => {
  if (values === undefined || values.length === 0) return { clauses: [], params: [] };
  const placeholders = values.map(() => "?").join(", ");
  const clause = includeEmpty ? `(${column} IN (${placeholders}) OR ${column} = '')` : `${column} IN (${placeholders})`;
  return { clauses: [clause], params: [...values] };
};

export const mergeClauseSetsCore = (...sets: readonly SqlClauseSet[]): SqlClauseSet => ({
  clauses: sets.flatMap((set) => set.clauses),
  params: sets.flatMap((set) => set.params),
});
