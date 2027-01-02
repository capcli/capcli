import type {
  BuiltCellModule,
  CellManifest,
  RegistryCellEntry,
  RegistryColumnType,
  RegistryJson,
  RegistryViewColumn,
  RegistryViewParam,
  SystemManifest,
  ViewKeyFields,
  ViewSpec,
} from "@capcli/protocol";

export interface CellModuleDescriptor {
  readonly manifest: BuiltCellModule["manifest"];
  readonly fixtures: BuiltCellModule["fixtures"];
}

export interface StagedSourceRecord {
  readonly file_path: string;
  readonly source_text: string;
  readonly module_id?: string | undefined;
}

export interface StagedCellSupportSource extends StagedSourceRecord {
  readonly cell_id: string;
}

export interface StagedSourceTexts {
  readonly system_manifest: SystemManifest;
  readonly lib_file_locs: readonly number[];
  readonly module_lib_file_locs: Readonly<Record<string, readonly number[]>>;
  readonly lib_sources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cell_sources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cell_support_sources: readonly StagedCellSupportSource[];
  readonly resource_sources: Readonly<Record<string, StagedSourceRecord>>;
  readonly external_view_sources: Readonly<Record<string, StagedSourceRecord>>;
  readonly scenario_sources: Readonly<Record<string, StagedSourceRecord>>;
  readonly views: readonly StagedExtractedView[];
}

export interface StagedCellModuleEntry {
  readonly file_path: string;
  readonly source_text: string;
  readonly worker_js_bytes: Uint8Array;
  readonly module: CellModuleDescriptor;
}

export interface StagedExtractedView {
  readonly id: string;
  readonly sql: string;
  readonly module_id?: string | undefined;
}

export interface StagedScenarioFile {
  readonly file_path: string;
  readonly module_id?: string | undefined;
}

export interface ExtractedBundleArtifacts extends Pick<RegistryJson, "resources"> {
  readonly system_manifest: SystemManifest;
  readonly lib_file_locs: readonly number[];
  readonly cell_modules: Readonly<Record<string, StagedCellModuleEntry>>;
  readonly registry_cells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, StagedExtractedView>>;
  readonly external_views: NonNullable<RegistryJson["external_views"]>;
  readonly resource_owners: Readonly<Record<string, string | undefined>>;
  readonly scenario_files: readonly StagedScenarioFile[];
}

export type ScenarioHarnessArtifacts = Omit<
  ExtractedBundleArtifacts,
  "lib_file_locs" | "cell_modules" | "scenario_files" | "resource_owners"
> & {
  readonly cell_manifests: Readonly<Record<string, CellManifest>>;
  readonly resource_owners: Readonly<Record<string, string | null>>;
};

export interface ScenarioRunOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
}

type TokKind = "ident" | "param" | "str" | "num" | "op" | "punct";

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
  | { readonly k: "cast"; readonly expr: Expr; readonly to_type: RegistryColumnType }
  | {
      readonly k: "case";
      readonly branches: readonly { readonly when: Expr; readonly then_expr: Expr }[];
      readonly else_expr: Expr | null;
    };

export interface Proj {
  readonly expr: Expr;
  readonly alias: string;
}

interface TableSrcBase {
  readonly alias: string | null;
  readonly cols: Readonly<Record<string, RegistryColumnType>>;
}

export type TableSrc =
  | (TableSrcBase & { readonly kind: "table"; readonly table: string })
  | (TableSrcBase & { readonly kind: "cte"; readonly table: string; readonly sub: ProvenSelect })
  | (TableSrcBase & { readonly kind: "subquery"; readonly sub: ProvenSelect });

export interface ProvenViewEntry extends ViewSpec {
  readonly canonical_sql: string;
  readonly distinct: boolean;
}

export interface OrderItem {
  readonly expr: Expr;
  readonly dir: "asc" | "desc";
}

export interface SelectAst {
  readonly distinct: boolean;
  readonly projs: readonly Proj[];
  readonly sources: readonly TableSrc[];
  readonly on_exprs: readonly Expr[];
  readonly where: Expr | null;
  readonly group_by: readonly Expr[];
  readonly having: Expr | null;
  readonly order_by: readonly OrderItem[];
  readonly limit: Expr | null;
}

export interface ParseStep<T> {
  readonly value: T;
  readonly pos: number;
}

export interface ProvenSelect extends ViewKeyFields {
  readonly cols: readonly RegistryViewColumn[];
  readonly params: readonly RegistryViewParam[];
  readonly distinct: boolean;
  readonly root_only: boolean;
  readonly ast: SelectAst;
  readonly ctes: Readonly<Record<string, ProvenSelect>>;
}
