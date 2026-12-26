import { externalView, int, s } from "@capcli/sdk";

export default externalView("graph", "impact")
  .doc("Transitive outbound graph impact traversal (aggregate taint; never allowed in Cell.prefetch[])")
  .taintPolicy("aggregate")
  .params(s.object({ root: s.string(), max_depth: s.int().optional() }))
  .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
  .simMock([{ id: "n2", depth: int(1), title: "Downstream" }])
  .build();
