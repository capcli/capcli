import type { Int, JcsObject, JcsValue } from "@capcli/protocol";

declare module "@capcli/sdk" {
  interface CellMessages {
    readonly "item.ext_patch": { readonly id: string; readonly note: string };
    readonly "item.ingest_untrusted": {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly "item.upsert": {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly "schema_def.define": {
      readonly fields: readonly { readonly name: string; readonly required: boolean; readonly type: "string" | "number" | "boolean" }[];
      readonly kind: string;
    };
  }
  interface CellStates {
    readonly item: {
      readonly id: string;
      readonly kind: string;
      readonly links: readonly string[];
      readonly note: string | null;
      readonly props: JcsObject;
      readonly title: string;
    };
    readonly schema_def: {
      readonly fields: readonly { readonly name: string; readonly required: boolean; readonly type: "string" | "number" | "boolean" }[];
      readonly kind: string;
    };
  }
  interface TopicMessages {}
  interface IoOperations {}
  interface Views {
    readonly item_list: {
      readonly params: Record<string, never>;
      readonly row: { readonly id: string; readonly kind: string; readonly title: string; readonly row_epoch: Int };
    };
    readonly schema_def_by_kind: {
      readonly params: { readonly kind?: string | null | undefined };
      readonly row: { readonly kind: string; readonly fields: JcsValue; readonly row_epoch: Int };
    };
  }
  interface ExternalViews {
    readonly "graph.impact": {
      readonly params: { readonly max_depth?: Int | undefined; readonly root: string };
      readonly row: { readonly depth: Int; readonly id: string; readonly title: string };
    };
  }
}
