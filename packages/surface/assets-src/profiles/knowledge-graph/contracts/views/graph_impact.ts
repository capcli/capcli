import { externalView, int, s } from "@capcli/sdk";

export default externalView("graph", "impact")
  .doc("Breadth-first outbound impact set for node cells, aggregate taint")
  .taint_policy("aggregate")
  .params(s.object({ root: s.string(), max_depth: s.int().optional() }))
  .row(s.object({ id: s.string(), depth: s.int(), title: s.string() }))
  .sim_mock([
    { id: "node_b", depth: int(1), title: "Direct neighbour" },
    { id: "node_c", depth: int(2), title: "Second hop" },
  ])
  .build();
