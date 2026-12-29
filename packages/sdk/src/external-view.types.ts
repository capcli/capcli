import type { ExternalViewSpec, JcsObject, PatchPhase, SchemaDef, TaintPolicy } from "@capcli/protocol";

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

export interface ExternalViewBuilder<TPhase extends ExternalViewBuildPhase = InitialExternalViewPhase> {
  readonly doc: TPhase["hasDoc"] extends false
    ? (text: string) => ExternalViewBuilder<Omit<TPhase, "hasDoc"> & PatchPhase<ExternalViewBuildPhase, { readonly hasDoc: true }>>
    : never;
  readonly taintPolicy: (policy: TaintPolicy) => ExternalViewBuilder<TPhase>;
  readonly params: TPhase["hasParams"] extends false
    ? <TParams>(
        schema: SchemaDef<TParams>,
      ) => ExternalViewBuilder<Omit<TPhase, "hasParams"> & PatchPhase<ExternalViewBuildPhase, { readonly hasParams: true }>>
    : never;
  readonly row: TPhase["hasRow"] extends false
    ? <TRow>(
        schema: SchemaDef<TRow>,
      ) => ExternalViewBuilder<Omit<TPhase, "hasRow"> & PatchPhase<ExternalViewBuildPhase, { readonly hasRow: true }>>
    : never;
  readonly simMock: TPhase["hasSimMock"] extends false
    ? (
        rows: readonly JcsObject[],
      ) => ExternalViewBuilder<Omit<TPhase, "hasSimMock"> & PatchPhase<ExternalViewBuildPhase, { readonly hasSimMock: true }>>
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
