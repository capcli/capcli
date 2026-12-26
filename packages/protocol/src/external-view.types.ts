import type { SchemaNode } from "./schema.types.js";
import type { JcsObject } from "./wire.types.js";

/**
 * How an external view provider accounts for taint in its rows:
 * `aggregate` marks the whole response untrusted when any contributing
 * input was untrusted; `clean_only` serves from a materialized index that
 * excludes untrusted inputs.
 */
export type TaintPolicy = "aggregate" | "clean_only";

/**
 * Static descriptor for a polyglot view provider, declared in
 * `contracts/views/<id>.ts`, hashed into the bundle, and emitted into
 * `registry.json` under `external_views` keyed by `<provider>.<view>`.
 * External views are read-only overlays: banned from `Cell.prefetch[]`.
 */
export interface ExternalViewSpec {
  readonly provider: string;
  readonly view: string;
  readonly doc: string;
  readonly taint_policy: TaintPolicy;
  readonly params: SchemaNode;
  readonly row: SchemaNode;
  readonly sim_mock: readonly JcsObject[];
}
