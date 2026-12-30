import { int, scenario } from "@capcli/sdk";

export default scenario("graph_soft_schema_and_taint_wall")
  .scope("tenant_acme")
  .run(async (t) => {
    await t.emit("schema_def:note.define", {
      kind: "note",
      fields: [
        { name: "priority", type: "number", required: true },
        { name: "tag", type: "string", required: false },
      ],
    });
    await t.drain();

    await t.emit("item:n1.upsert", { id: "n1", kind: "note", title: "Root", links: ["n2"], props: { priority: 1 } });
    await t.drain();
    t.assertCell("item", "n1", (st) => st?.title === "Root");

    await t.assertDenied(
      () => t.emit("item:n_bad.upsert", { id: "n_bad", kind: "note", title: "Bad", links: [], props: { unknown: true } }),
      "E_CONTRACT_VIOLATION",
    );

    await t.assertDenied(
      () => t.emitUntrusted("item:n2.upsert", { id: "n2", kind: "note", title: "X", links: [], props: { priority: 1 } }),
      "E_TAINT_REJECTED",
    );

    await t.emitUntrusted("item:n2.ingest_untrusted", { id: "n2", kind: "note", title: "External", links: ["n3"], props: { priority: 2 } });
    await t.emitUntrusted("item:n1.ext_patch", { id: "n1", note: "annotated" });
    await t.drain();
    t.assertCell("item", "n1", (st) => st?.note === "annotated");

    const rows = t.query("item_list", {});
    t.assert(rows.items.length === 2, "expected 2 sealed item rows");
    t.asScope("tenant_other", (other) => {
      t.assert(other.query("item_list", {}).items.length === 0, "cross-tenant leak");
    });

    const impact = t.query("graph.impact", { root: "n1", max_depth: int(2) });
    t.assert(impact.items.length === 1 && impact.items[0]?.id === "n2", "expected offline sim_mock");
  });
