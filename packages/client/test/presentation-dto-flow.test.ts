import { describe, expect, test } from "bun:test";
import type { CapsResult, InspectCellResult, InspectCorrResult, JcsObject } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import { decodeTransportResult, encodeTransportResult } from "@capcli/protocol";
import { formatSurfaceResult } from "../src/format.core.js";

const width = (text: string): number => text.length;

const inspectCell: InspectCellResult = {
  id: "ledger",
  schema_ver: 3,
  doc: "ledger cell",
  summary: "money",
  concurrency: { mode: "partitioned", partition_by: "account_id" },
  retired: false,
  indexes: ["account_id", ["status", "created_at"]],
  refs: [{ path: "buyer_id", target_cell: "buyer_profile" }],
  rights: ["emit:ledger.append", "view:ledger_queue"],
  prefetch: { queue: { view_id: "ledger_queue" } },
  subscribes: ["topic.orders"],
  permit_id: "perm_1",
  can_invoke: { covered: 1, total: 2 },
  transitions_applicable: true,
  handles: [
    {
      msg: "append",
      transitions: [{ from: "open", to: "posted", observed: 7 }],
      require_clean: true,
      require_right: "emit:ledger.append",
      covered: true,
    },
  ],
  observed_transitions: [{ msg: "append", from_status: "open", to_status: "posted", count: 7 }],
  coverage: { covered: ["append"], missing: [{ msg: "reverse", missing_right: "emit:ledger.reverse" }] },
  fixtures: [{ name: "happy", golden: true, expect_effects: [{ kind: "Mutate" }, { kind: "Send" }] }],
  live: { cell_type: "ledger", rows: 42, status_counts: { active: 40, quarantined: 2 }, quarantined: 2, dlq: 1 },
};

const caps: CapsResult = {
  attention_only: false,
  cells: [],
  cells_total: 0,
  has_more: false,
  views: ["ledger_queue"],
  resources: [],
  servers: [{ id: "io", status: "up", lag_commit_seq: 0, quarantined_count: 0, degraded: false }],
  pending_applies: [
    {
      id: "apply_1",
      root_id: "root_1",
      bundle_sha256: "c".repeat(64),
      base_bundle_sha: "d".repeat(64),
      env: "prod",
      change_class: "additive_surface",
      proposed_by: "human_1",
      created_at: 123,
      status: "pending",
    },
  ],
};

const corr: InspectCorrResult = {
  corr_id: "corr_1",
  turns: [],
  signals: [
    {
      signal_id: "sig_1",
      target: "ledger.append",
      status: "queued",
      attempts: 2,
      deliver_at: 100,
      leased_until: null,
    },
  ],
  pending_signals: [
    {
      signal_id: "sig_1",
      target: "ledger.append",
      status: "queued",
      attempts: 2,
      deliver_at: 100,
      leased_until: null,
    },
  ],
};

const roundTripData = (data: JcsObject): JcsObject => {
  const encoded = encodeTransportResult({
    outcome: "OK",
    exit_code: 0,
    frame: { kind: "snapshot", token: null, text: "rendered", json: JSON.stringify(data) },
  });
  const decoded = decodeTransportResult(JSON.stringify(encoded));
  const parsed = parseJcs(decoded.result.frame?.json ?? "{}");
  if (!isJcsObject(parsed)) throw new Error("frame data must be object");
  return parsed;
};

const asData = (value: object): JcsObject => {
  const parsed = parseJcs(JSON.stringify(value));
  if (!isJcsObject(parsed)) throw new Error("dto must be object");
  return parsed;
};

describe("canonical presentation DTO field flow", () => {
  test("inspect cell restored fields survive RPC encode/decode and render", () => {
    const data = roundTripData(asData(inspectCell));
    expect(data["indexes"]).toEqual(["account_id", ["status", "created_at"]]);
    expect(data["refs"]).toEqual([{ path: "buyer_id", target_cell: "buyer_profile" }]);
    expect(data["rights"]).toEqual(["emit:ledger.append", "view:ledger_queue"]);
    expect(data["prefetch"]).toEqual({ queue: { view_id: "ledger_queue" } });
    expect(data["observed_transitions"]).toEqual([{ msg: "append", from_status: "open", to_status: "posted", count: 7 }]);
    expect(data["coverage"]).toEqual({ covered: ["append"], missing: [{ msg: "reverse", missing_right: "emit:ledger.reverse" }] });
    expect(data["live"]).toEqual(asData(inspectCell.live));
    expect(JSON.stringify(data["fixtures"])).toBe(JSON.stringify(inspectCell.fixtures));
    const result: VerbResult = {
      ok: true,
      verb: "inspect",
      state_modified: false,
      data,
      presentation: { kind: "inspect_cell", value: inspectCell },
      next_command: "capcli status --caps",
    };
    const text = formatSurfaceResult(result, false, width);
    for (const fragment of [
      "rights: emit:ledger.append",
      "indexes: account_id, status+created_at",
      "refs: buyer_id->buyer_profile",
      "prefetch: queue=ledger_queue",
      "coverage: covered=[append] missing=[reverse:emit:ledger.reverse]",
      "observed: append open->posted[7]",
      "happy (golden) expect=[Mutate,Send]",
      "health: ledger rows=42",
      "status=active:40,quarantined:2",
    ]) {
      expect(text).toContain(fragment);
    }
  });

  test("caps pending_applies rows survive RPC encode/decode and render", () => {
    const data = roundTripData(asData(caps));
    expect(JSON.stringify(data["pending_applies"])).toBe(JSON.stringify(caps.pending_applies));
    const result: VerbResult = {
      ok: true,
      verb: "status",
      state_modified: false,
      data,
      presentation: { kind: "caps", value: caps },
      next_command: "capcli inspect pending_applies",
    };
    const text = formatSurfaceResult(result, false, width);
    expect(text).toContain("pending_apply apply_1  pending  additive_surface  env=prod  by=human_1");
  });

  test("inspect corr signals and pending_signals survive RPC encode/decode and render", () => {
    const data = roundTripData(asData(corr));
    expect(JSON.stringify(data["signals"])).toBe(JSON.stringify(corr.signals));
    expect(JSON.stringify(data["pending_signals"])).toBe(JSON.stringify(corr.pending_signals));
    const result: VerbResult = {
      ok: true,
      verb: "inspect",
      state_modified: false,
      data,
      presentation: { kind: "inspect_corr", value: corr },
      next_command: "capcli status --caps",
    };
    const text = formatSurfaceResult(result, false, width);
    expect(text).toContain("1 signals, 1 pending");
    expect(text).toContain("signal sig_1  ledger.append  queued  attempts=2");
  });
});
