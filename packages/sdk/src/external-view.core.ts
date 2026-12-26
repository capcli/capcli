import {
  type ExternalViewSpec,
  type JcsObject,
  type SchemaNode,
  type TaintPolicy,
  assertStrictJcs,
  isArrayOf,
  isJcsObject,
  pickOneOf,
  unwrapSchema,
  validateSchemaNode,
} from "@capcli/protocol";
import type { ExternalViewBuilder, InitialExternalViewPhase } from "./external-view.types.js";
import { assertNonEmptyCore, assertSafeEntityIdCore, fail } from "./fail.core.js";
import { isSchemaNodeCarrier, once } from "./schema.core.js";

const TAINT_POLICIES: readonly TaintPolicy[] = ["aggregate", "clean_only"];

interface ExternalViewState {
  readonly provider: string;
  readonly view: string;
  readonly doc?: string;
  readonly taintPolicy: TaintPolicy;
  readonly params?: SchemaNode;
  readonly row?: SchemaNode;
  readonly simMock?: readonly JcsObject[];
}

interface ExternalViewBuilderCore {
  readonly doc: (text: string) => ExternalViewBuilderCore;
  readonly taintPolicy: (policy: unknown) => ExternalViewBuilderCore;
  readonly params: (schema: unknown) => ExternalViewBuilderCore;
  readonly row: (schema: unknown) => ExternalViewBuilderCore;
  readonly simMock: (rows: unknown) => ExternalViewBuilderCore;
  readonly build: () => ExternalViewSpec;
}

const objectSchemaOf = (schema: unknown, label: string): SchemaNode => {
  if (!isSchemaNodeCarrier(schema)) return fail(`${label} requires SchemaDef`);
  if (unwrapSchema(schema.node).kind !== "object") return fail(`${label} requires an object schema`);
  return schema.node;
};

const normalizeSimMock = (rows: unknown, label: string): readonly JcsObject[] => {
  if (!isArrayOf(rows)) return fail(`${label} simMock must be an array of row objects`);
  return Object.freeze(
    rows.map((row, index) => {
      const value = assertStrictJcs(row);
      if (!isJcsObject(value)) return fail(`${label} simMock[${index}] must be an object`);
      return Object.freeze(value);
    }),
  );
};

const buildSpec = (state: ExternalViewState): ExternalViewSpec => {
  const label = `externalView ${state.provider}.${state.view}`;
  if (state.doc === undefined) return fail(`${label} missing .doc()`);
  if (state.params === undefined) return fail(`${label} missing .params()`);
  if (state.row === undefined) return fail(`${label} missing .row()`);
  if (state.simMock === undefined) return fail(`${label} missing .simMock()`);
  for (const [index, row] of state.simMock.entries()) {
    const errs = validateSchemaNode(state.row, row);
    if (errs.length > 0) return fail(`${label} simMock[${index}] does not match row schema: ${errs.join("; ")}`);
  }
  return Object.freeze({
    provider: state.provider,
    view: state.view,
    doc: state.doc,
    taint_policy: state.taintPolicy,
    params: state.params,
    row: state.row,
    sim_mock: state.simMock,
  });
};

const makeBuilder = (state: ExternalViewState): ExternalViewBuilderCore => {
  const label = `externalView ${state.provider}.${state.view}`;
  const next = (patch: Partial<ExternalViewState>): ExternalViewBuilderCore => makeBuilder({ ...state, ...patch });
  return Object.freeze({
    doc: (text: string) => next({ doc: once(state.doc, "doc", assertNonEmptyCore(text, `${label} doc`)) }),
    taintPolicy: (policy: unknown) => {
      const hit = typeof policy === "string" ? pickOneOf(TAINT_POLICIES, policy) : undefined;
      return hit !== undefined ? next({ taintPolicy: hit }) : fail(`${label} taintPolicy must be aggregate or clean_only`);
    },
    params: (schema: unknown) => next({ params: once(state.params, "params", objectSchemaOf(schema, `${label} params`)) }),
    row: (schema: unknown) => next({ row: once(state.row, "row", objectSchemaOf(schema, `${label} row`)) }),
    simMock: (rows: unknown) => next({ simMock: once(state.simMock, "simMock", normalizeSimMock(rows, label)) }),
    build: () => buildSpec(state),
  });
};

const isPhasedExternalViewBuilder = (
  builder: ExternalViewBuilderCore,
): builder is ExternalViewBuilderCore & ExternalViewBuilder<InitialExternalViewPhase> =>
  [builder.doc, builder.taintPolicy, builder.params, builder.row, builder.simMock, builder.build].every((fn) => typeof fn === "function");

/**
 * Declare a polyglot provider view. `taintPolicy` defaults to `aggregate`
 * (the safe accounting); doc, params, row, and simMock are required phases.
 */
export const externalView = (provider: string, view: string): ExternalViewBuilder<InitialExternalViewPhase> => {
  const builder = makeBuilder({
    provider: assertSafeEntityIdCore(provider, "externalView provider"),
    view: assertSafeEntityIdCore(view, "externalView view"),
    taintPolicy: "aggregate",
  });
  return isPhasedExternalViewBuilder(builder) ? builder : fail("externalView builder shape corrupt");
};
