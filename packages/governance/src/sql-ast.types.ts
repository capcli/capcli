import type { RegistryViewColumn, RegistryViewEntry, RegistryViewParam } from "@capcli/protocol";

export type ColType = RegistryViewColumn["type"];
export type FieldClass = RegistryViewColumn["field_class"];
export type TokKind = "ident" | "param" | "str" | "num" | "op" | "punct";

export interface Tok {
  readonly kind: TokKind;
  readonly raw: string;
  readonly norm: string;
}

export type Expr =
  | { readonly k: "col"; readonly tbl: string | null; readonly name: string }
  | { readonly k: "param"; readonly name: string }
  | { readonly k: "str"; readonly val: string }
  | { readonly k: "num"; readonly val: number }
  | { readonly k: "null" }
  | { readonly k: "star" }
  | { readonly k: "paren"; readonly expr: Expr }
  | { readonly k: "not"; readonly expr: Expr }
  | { readonly k: "neg"; readonly expr: Expr }
  | { readonly k: "bin"; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly k: "is_null"; readonly expr: Expr; readonly negated: boolean }
  | { readonly k: "in"; readonly expr: Expr; readonly items: readonly Expr[]; readonly negated: boolean }
  | { readonly k: "call"; readonly name: string; readonly args: readonly Expr[] }
  | { readonly k: "cast"; readonly expr: Expr; readonly toType: ColType }
  | { readonly k: "case"; readonly branches: readonly { readonly when: Expr; readonly thenExpr: Expr }[]; readonly elseExpr: Expr | null };

export interface Proj {
  readonly expr: Expr;
  readonly alias: string;
}

export type TableSrc =
  | {
      readonly kind: "table";
      readonly alias: string | null;
      readonly table: string;
      readonly cols: Readonly<Record<string, ColType>>;
    }
  | {
      readonly kind: "cte";
      readonly alias: string | null;
      readonly table: string;
      readonly cols: Readonly<Record<string, ColType>>;
      readonly sub: ProvenSelect;
    }
  | {
      readonly kind: "subquery";
      readonly alias: string | null;
      readonly cols: Readonly<Record<string, ColType>>;
      readonly sub: ProvenSelect;
    };

/** Registry view entry carrying its proven canonical SQL and root-only flag. */
export interface ProvenViewEntry extends RegistryViewEntry {
  readonly root_only: boolean;
  readonly canonical_sql: string;
}

export interface OrderItem {
  readonly expr: Expr;
  readonly dir: "asc" | "desc";
}

export interface SelectAst {
  readonly distinct: boolean;
  readonly projs: readonly Proj[];
  readonly sources: readonly TableSrc[];
  readonly onExprs: readonly Expr[];
  readonly where: Expr | null;
  readonly groupBy: readonly Expr[];
  readonly having: Expr | null;
  readonly orderBy: readonly OrderItem[];
  readonly limit: Expr | null;
}

export interface ParseStep<T> {
  readonly value: T;
  readonly pos: number;
}

export interface ProvenSelect {
  readonly cols: readonly RegistryViewColumn[];
  readonly keyCol: string;
  readonly keyCell?: string | undefined;
  readonly priorityCol?: string | undefined;
  readonly optionalParams: readonly string[];
  readonly params: readonly RegistryViewParam[];
  readonly distinct: boolean;
  readonly rootOnly: boolean;
  readonly ast: SelectAst;
  readonly ctes: Readonly<Record<string, ProvenSelect>>;
}
