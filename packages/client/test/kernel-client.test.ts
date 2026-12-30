import { describe, expect, test } from "bun:test";
import type { CapsResult, VerbResult } from "@capcli/protocol";
import type { CapcliVerb } from "@capcli/protocol";
import { renderHelpTextCore } from "@capcli/protocol";
import { parseShellInvocation } from "../src/cli-parse.core.js";
import { HELP_ENV_LINES } from "../src/control-emit.wire.js";
import { formatCapsResult, formatSurfaceResult } from "../src/format.core.js";

const buildCliHelpText = (verb?: CapcliVerb): string => renderHelpTextCore({ verb, envLines: HELP_ENV_LINES });

const width = (text: string): number => text.length;
const caps: CapsResult = {
  attention_only: false,
  cells: [],
  cells_total: 0,
  has_more: false,
  views: [],
  resources: [],
  pending_applies: [],
  servers: [
    { id: "io", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false },
    { id: "graph", status: "degraded", lag_commit_seq: 3, quarantined_count: 2, degraded: true, health_error: "bus token unreadable" },
  ],
};

describe("per-server caps format", () => {
  test("formatCapsResult prints server status, lag, quarantine, degraded", () => {
    const text = formatCapsResult(caps, width, "capcli status");
    expect(text).toContain("graph");
    expect(text).toContain("lag_commit_seq 3");
    expect(text).toContain("quarantined 2");
    expect(text).toContain("degraded");
    expect(text).toContain("health_error bus token unreadable");
  });

  test("formatSurfaceResult renders caps.servers from the presentation", () => {
    const result: VerbResult = {
      ok: true,
      verb: "status",
      stateModified: false,
      data: {},
      nextCommand: "capcli status",
      presentation: { kind: "caps", value: caps },
    };
    const text = formatSurfaceResult(result, false, width);
    expect(text).toContain("graph");
    expect(text).toContain("degraded");
  });
});

describe("provider.view + provider repair surface", () => {
  test("help documents provider.view query and provider repair, never __svc", () => {
    expect(buildCliHelpText()).not.toContain("__svc");
    expect(buildCliHelpText("query")).toContain("provider.view");
    expect(buildCliHelpText("data")).toContain("provider");
  });

  test("parser accepts provider.view query and provider data repair; __svc is not a verb", () => {
    expect(JSON.stringify(parseShellInvocation(["query", "graph.impact", '{"root":"n1"}']))).toContain("graph.impact");
    expect(JSON.stringify(parseShellInvocation(["data", "repair", "graph", "--confirm"]))).toContain("graph");
    expect(() => parseShellInvocation(["__svc", "io"])).toThrow();
  });
});
