import type { ExternalViewSpec, JcsObject, SchemaDef, TaintPolicy } from "@capcli/protocol";

/**
 * Phased builder for a polyglot provider view declared in
 * `contracts/views/<id>.ts`. Builder-facing names are camelCase
 * (`taintPolicy`, `simMock`); `build()` emits the snake_case
 * `ExternalViewSpec` that lands in `registry.json`.
 */
export interface ExternalViewBuildPhase {
  readonly hasDoc: boolean;
  readonly hasParams: boolean;
  readonly hasRow: boolean;
  readonly hasSimMock: boolean;
}

export type InitialExternalViewPhase = {
  readonly hasDoc: false;
  readonly hasParams: false;
  readonly hasRow: false;
  readonly hasSimMock: false;
};

type SetExternalViewPhase<TPhase extends ExternalViewBuildPhase, TPatch extends Partial<ExternalViewBuildPhase>> = {
  readonly hasDoc: TPatch["hasDoc"] extends boolean ? TPatch["hasDoc"] : TPhase["hasDoc"];
  readonly hasParams: TPatch["hasParams"] extends boolean ? TPatch["hasParams"] : TPhase["hasParams"];
  readonly hasRow: TPatch["hasRow"] extends boolean ? TPatch["hasRow"] : TPhase["hasRow"];
  readonly hasSimMock: TPatch["hasSimMock"] extends boolean ? TPatch["hasSimMock"] : TPhase["hasSimMock"];
};

export interface ExternalViewBuilder<TPhase extends ExternalViewBuildPhase = InitialExternalViewPhase> {
  readonly doc: TPhase["hasDoc"] extends false
    ? (text: string) => ExternalViewBuilder<SetExternalViewPhase<TPhase, { readonly hasDoc: true }>>
    : never;
  readonly taintPolicy: (policy: TaintPolicy) => ExternalViewBuilder<TPhase>;
  readonly params: TPhase["hasParams"] extends false
    ? <TParams>(schema: SchemaDef<TParams>) => ExternalViewBuilder<SetExternalViewPhase<TPhase, { readonly hasParams: true }>>
    : never;
  readonly row: TPhase["hasRow"] extends false
    ? <TRow>(schema: SchemaDef<TRow>) => ExternalViewBuilder<SetExternalViewPhase<TPhase, { readonly hasRow: true }>>
    : never;
  readonly simMock: TPhase["hasSimMock"] extends false
    ? (rows: readonly JcsObject[]) => ExternalViewBuilder<SetExternalViewPhase<TPhase, { readonly hasSimMock: true }>>
    : never;
  readonly build: TPhase["hasDoc"] extends true
    ? TPhase["hasParams"] extends true
      ? TPhase["hasRow"] extends true
        ? TPhase["hasSimMock"] extends true
          ? () => ExternalViewSpec
          : never
        : never
      : never
    : never;
}
