import { describe, expect, test } from "bun:test";
import { type ContractSendMap, type TypedCellRight, bind, cell, s } from "../src/index.js";

declare module "../src/contracts.types.js" {
  interface CellMessages {
    readonly "probe.ping": { readonly order_id: string };
  }
  interface Views {
    readonly probe_view: {
      readonly params: { readonly account_id: string };
      readonly row: { readonly account_id: string; readonly score: number };
    };
  }
  interface ExternalViews {
    readonly "graph.neighbors": {
      readonly params: { readonly node_id: string };
      readonly row: { readonly node_id: string };
    };
  }
}

describe("contracts augmentation", () => {
  test("cell rights accept internal views and reject external views", () => {
    const internal: TypedCellRight = "view:probe_view";
    expect(internal).toBe("view:probe_view");
    // @ts-expect-error external view rights are not cell rights
    const external: TypedCellRight = "view:graph.neighbors";
    expect(String(external)).toBe("view:graph.neighbors");
  });

  test("augmented send map and view params type the builder", () => {
    const payload: ContractSendMap["probe.ping"] = { order_id: "ord_1" };
    const built = cell("probe")
      .doc("probe")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({
        ping: {
          schema: s.object({ order_id: s.string() }),
          require_clean: true,
          prefetch: { risk: ["probe_view", { account_id: bind.payload("order_id") }] },
        },
      })
      .handlers({ ping: ({ views }) => (views.risk.one()?.score === 1 ? [] : []) })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload, expectEffects: [] })])
      .build();
    expect(built.manifest.messages["ping"]?.require_clean).toBe(true);
    expect(built.manifest.messages["ping"]?.prefetch).toEqual({
      risk: { view_id: "probe_view", params: { account_id: { source: "payload", path: "order_id" } } },
    });
  });
});
