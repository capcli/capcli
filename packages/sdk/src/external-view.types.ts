import type { ExternalViewSpec, JcsObject, PatchPhase, SchemaDef, TaintPolicy } from "@capcli/protocol";

export interface ExternalViewBuildPhase {
  readonly has_doc: boolean;
  readonly has_params: boolean;
  readonly has_row: boolean;
  readonly has_sim_mock: boolean;
}

export type InitialExternalViewPhase = {
  readonly has_doc: false;
  readonly has_params: false;
  readonly has_row: false;
  readonly has_sim_mock: false;
};

export interface ExternalViewBuilder<TPhase extends ExternalViewBuildPhase = InitialExternalViewPhase> {
  readonly doc: TPhase["has_doc"] extends false
    ? (text: string) => ExternalViewBuilder<Omit<TPhase, "has_doc"> & PatchPhase<ExternalViewBuildPhase, { readonly has_doc: true }>>
    : never;
  readonly taint_policy: (policy: TaintPolicy) => ExternalViewBuilder<TPhase>;
  readonly params: TPhase["has_params"] extends false
    ? <TParams>(
        schema: SchemaDef<TParams>,
      ) => ExternalViewBuilder<Omit<TPhase, "has_params"> & PatchPhase<ExternalViewBuildPhase, { readonly has_params: true }>>
    : never;
  readonly row: TPhase["has_row"] extends false
    ? <TRow>(
        schema: SchemaDef<TRow>,
      ) => ExternalViewBuilder<Omit<TPhase, "has_row"> & PatchPhase<ExternalViewBuildPhase, { readonly has_row: true }>>
    : never;
  readonly sim_mock: TPhase["has_sim_mock"] extends false
    ? (
        rows: readonly JcsObject[],
      ) => ExternalViewBuilder<Omit<TPhase, "has_sim_mock"> & PatchPhase<ExternalViewBuildPhase, { readonly has_sim_mock: true }>>
    : never;
  readonly build: TPhase["has_doc"] extends true
    ? TPhase["has_params"] extends true
      ? TPhase["has_row"] extends true
        ? TPhase["has_sim_mock"] extends true
          ? () => ExternalViewSpec
          : never
        : never
      : never
    : never;
}
