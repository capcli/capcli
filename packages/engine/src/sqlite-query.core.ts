import type { SqlScalar } from "@capcli/protocol";

interface SqlClauseSet {
  readonly clauses: readonly string[];
  readonly params: readonly SqlScalar[];
}

export const withScopeClauseCore = (clauses: readonly string[], params: readonly SqlScalar[], scopeKey: string): SqlClauseSet =>
  scopeKey === "*" ? { clauses, params } : { clauses: [...clauses, "scope_key = ?"], params: [...params, scopeKey] };

export const whereSqlOf = (clauses: readonly string[]): string => (clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "");
