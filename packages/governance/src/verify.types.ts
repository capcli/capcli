import type {
  BuiltCellModule,
  CellManifest,
  RegistryCellEntry,
  RegistryJson,
  RegistryViewColumn,
  RegistryViewParam,
  StagedBundleArtifact,
  SystemManifest,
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
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly moduleLibFileLocs: Readonly<Record<string, readonly number[]>>;
  readonly libSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cellSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly cellSupportSources: readonly StagedCellSupportSource[];
  readonly resourceSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly externalViewSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly scenarioSources: Readonly<Record<string, StagedSourceRecord>>;
  readonly views: readonly StagedExtractedView[];
}

export interface StagedCellModuleEntry {
  readonly file_path: string;
  readonly source_text: string;
  readonly workerJsBytes: Uint8Array;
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
  readonly systemManifest: SystemManifest;
  readonly libFileLocs: readonly number[];
  readonly cellModules: Readonly<Record<string, StagedCellModuleEntry>>;
  readonly registryCells: Readonly<Record<string, RegistryCellEntry>>;
  readonly views: Readonly<Record<string, StagedExtractedView>>;
  readonly externalViews: NonNullable<RegistryJson["external_views"]>;
  readonly resourceOwners: Readonly<Record<string, string | undefined>>;
  readonly scenarioFiles: readonly StagedScenarioFile[];
}

export type ScenarioHarnessArtifacts = Omit<
  ExtractedBundleArtifacts,
  "libFileLocs" | "cellModules" | "scenarioFiles" | "resourceOwners"
> & {
  readonly cellManifests: Readonly<Record<string, CellManifest>>;
  readonly resourceOwners: Readonly<Record<string, string | null>>;
};

export interface ScenarioRunOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
}

export interface SignedStagedBundle extends StagedBundleArtifact {
  readonly bundle_sig_json?: string | null | undefined;
  readonly bundle_unsigned?: boolean | undefined;
}

export type ColType = RegistryViewColumn["type"];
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
  | { readonly k: "cast"; readonly expr: Expr; readonly toType: ColType }
  | { readonly k: "case"; readonly branches: readonly { readonly when: Expr; readonly thenExpr: Expr }[]; readonly elseExpr: Expr | null };

export interface Proj {
  readonly expr: Expr;
  readonly alias: string;
}

interface TableSrcBase {
  readonly alias: string | null;
  readonly cols: Readonly<Record<string, ColType>>;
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
