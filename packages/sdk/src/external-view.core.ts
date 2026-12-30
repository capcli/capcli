import {
  EXTERNAL_VIEW_TAINT_POLICIES,
  type ExternalViewSpec,
  type JcsObject,
  type SchemaNode,
  assertStrictJcs,
  contractFail,
  isArrayOf,
  isJcsObject,
  pickOneOf,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";
import { type PhasedNext, makePhasedBuilder } from "./builder.core.js";
import type { ExternalViewBuilder, InitialExternalViewPhase } from "./external-view.types.js";
import { assertNonEmptyCore, assertSafeEntityIdCore } from "./fail.core.js";
import { isSchemaNodeCarrier, once } from "./schema.core.js";

interface ExternalViewState extends Omit<ExternalViewSpec, "doc" | "params" | "row" | "sim_mock"> {
  readonly doc?: string;
  readonly params?: SchemaNode;
  readonly row?: SchemaNode;
  readonly sim_mock?: readonly JcsObject[];
}

interface ExternalViewBuilderCore {
  readonly doc: (text: string) => ExternalViewBuilderCore;
  readonly taint_policy: (policy: unknown) => ExternalViewBuilderCore;
  readonly params: (schema: unknown) => ExternalViewBuilderCore;
  readonly row: (schema: unknown) => ExternalViewBuilderCore;
  readonly sim_mock: (rows: unknown) => ExternalViewBuilderCore;
  readonly build: () => ExternalViewSpec;
}

const objectSchemaOf = (schema: unknown, label: string): SchemaNode => {
  if (!isSchemaNodeCarrier(schema)) return contractFail(`${label} requires SchemaDef`);
  if (unwrapSchema(schema.node).kind !== "object") return contractFail(`${label} requires an object schema`);
  return schema.node;
};

const normalizeSimMock = (rows: unknown, label: string): readonly JcsObject[] => {
  if (!isArrayOf(rows)) return contractFail(`${label} sim_mock must be an array of row objects`);
  return Object.freeze(
    rows.map((row, index) => {
      const value = assertStrictJcs(row);
      if (!isJcsObject(value)) return contractFail(`${label} sim_mock[${index}] must be an object`);
      return Object.freeze(value);
    }),
  );
};

const buildSpec = (state: ExternalViewState): ExternalViewSpec => {
  const label = `externalView ${state.provider}.${state.view}`;
  if (state.doc === undefined) return contractFail(`${label} missing .doc()`);
  if (state.params === undefined) return contractFail(`${label} missing .params()`);
  if (state.row === undefined) return contractFail(`${label} missing .row()`);
  if (state.sim_mock === undefined) return contractFail(`${label} missing .sim_mock()`);
  for (const [index, row] of state.sim_mock.entries()) {
    const errs = validateSchemaNode(state.row, row);
    if (errs.length > 0) return contractFail(`${label} sim_mock[${index}] does not match row schema: ${errs.join("; ")}`);
  }
  return Object.freeze({
    provider: state.provider,
    view: state.view,
    doc: state.doc,
    taint_policy: state.taint_policy,
    params: state.params,
    row: state.row,
    sim_mock: state.sim_mock,
  });
};

const externalViewMethods = (state: ExternalViewState, next: PhasedNext<ExternalViewState>): ExternalViewBuilderCore => {
  const label = `externalView ${state.provider}.${state.view}`;
  return {
    doc: (text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, `${label} doc`)) }),
    taint_policy: (policy: unknown) => {
      const hit = typeof policy === "string" ? pickOneOf(EXTERNAL_VIEW_TAINT_POLICIES, policy) : undefined;
      return hit !== undefined ? next({ taint_policy: hit }) : contractFail(`${label} taint_policy must be aggregate or clean_only`);
    },
    params: (schema: unknown) => next({ params: once(state.params, "params", objectSchemaOf(schema, `${label} params`)) }),
    row: (schema: unknown) => next({ row: once(state.row, "row", objectSchemaOf(schema, `${label} row`)) }),
    sim_mock: (rows: unknown) => next({ sim_mock: once(state.sim_mock, "sim_mock", normalizeSimMock(rows, label)) }),
    build: () => buildSpec(state),
  };
};

export const externalView = (provider: string, view: string): ExternalViewBuilder<InitialExternalViewPhase> =>
  makePhasedBuilder<ExternalViewState, ExternalViewBuilderCore, ExternalViewBuilder<InitialExternalViewPhase>>(
    {
      provider: assertSafeEntityIdCore(provider, "externalView provider"),
      view: assertSafeEntityIdCore(view, "externalView view"),
      taint_policy: "aggregate",
    },
    externalViewMethods,
    ["doc", "taint_policy", "params", "row", "sim_mock", "build"],
    "externalView",
  );
