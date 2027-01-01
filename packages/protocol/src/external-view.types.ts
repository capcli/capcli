import type { ModuleFields } from "./cell.types.js";
import type { SchemaNode } from "./schema.types.js";
import type { JcsObject } from "./wire.types.js";

export type TaintPolicy = "aggregate" | "clean_only";

export interface ExternalViewSpec extends ModuleFields {
  readonly provider: string;
  readonly view: string;
  readonly doc: string;
  readonly taint_policy: TaintPolicy;
  readonly params: SchemaNode;
  readonly row: SchemaNode;
  readonly sim_mock: readonly JcsObject[];
}
