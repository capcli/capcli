import { describe, expect, test } from "bun:test";
import {
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type LogSnapshotRequest,
  type LogSnapshotResponse,
  type LogTailRequest,
  type LogTailResponse,
  type SchemaMeta,
  type SchemaNode,
  assertStrictJcs,
  canonicalizeJcs,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { invokeRpcControlVerb } from "../src/index.js";

describe("fs-ext export stability", () => {
  test("client exports invokeRpcControlVerb", () => {
    expect(typeof invokeRpcControlVerb).toBe("function");
    expect(invokeRpcControlVerb.length).toBeGreaterThanOrEqual(3);
  });

  test("protocol exports JCS and schema validators", () => {
    expect(typeof canonicalizeJcs).toBe("function");
    expect(typeof parseJcs).toBe("function");
    expect(typeof assertStrictJcs).toBe("function");
    expect(typeof validateSchemaNode).toBe("function");
    expect(canonicalizeJcs({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(parseJcs('{"a":2,"b":1}')).toEqual({ a: 2, b: 1 });
    expect(assertStrictJcs({ a: [1, "x", null, true] })).toEqual({ a: [1, "x", null, true] });
  });

  test("protocol exports DiagCode values", () => {
    expect(DiagCode.E_STALE_FENCE).toBe("E_STALE_FENCE");
    expect(DiagCode.E_CURSOR_EXPIRED).toBe("E_CURSOR_EXPIRED");
    expect(DiagCode.E_PERMISSION_DENIED).toBe("E_PERMISSION_DENIED");
  });

  test("SchemaNode and SchemaMeta shapes validate values", () => {
    const meta: SchemaMeta = { secret: true, tags: { fs: "ro" } };
    const node: SchemaNode = {
      kind: "object",
      properties: {
        name: { kind: "primitive", primitive: "string", meta: {} },
        token: { kind: "primitive", primitive: "string", meta },
      },
      required: ["name"],
      additional_properties: false,
      meta: {},
    };
    expect(validateSchemaNode(node, { name: "acct_9" })).toEqual([]);
    expect(validateSchemaNode(node, { name: 9 }).length).toBeGreaterThan(0);
    expect(meta.secret).toBe(true);
  });

  test("log snapshot and tail types carry changefeed entries", () => {
    const snapshotRequest: LogSnapshotRequest = { mode: "state" };
    const tailRequest: LogTailRequest = { after_seq: 7, limit: 200, mode: "state" };
    const row: ChangefeedRowEntry = {
      kind: "row",
      commit_seq: 8,
      seq: 8,
      state_epoch: 1,
      schema_ver: 1,
      cell_type: "buyer_profile",
      partition_key: "acct_9",
      scope_key: "tenant_a",
      taint: "clean",
      deleted_at: null,
      ctx_ts: 0,
      post_state: { name: "acct_9" },
    };
    const bundleChanged: ChangefeedBundleChangedEntry = {
      kind: "bundle_changed",
      commit_seq: 9,
      from_sha: null,
      to_sha: "a".repeat(64),
      direction: "forward",
      schema_hash: "b".repeat(64),
    };
    const entries: readonly ChangefeedEntry[] = [row, bundleChanged];
    const snapshot: LogSnapshotResponse = {
      entries: [row],
      snapshot_commit_seq: 8,
      bundle_sha: null,
    };
    const tail: LogTailResponse = { entries, high_water_commit_seq: 9 };
    expect(snapshotRequest.mode).toBe("state");
    expect(tailRequest.after_seq).toBe(7);
    expect(snapshot.entries[0]?.partition_key).toBe("acct_9");
    expect(snapshot.snapshot_commit_seq).toBe(8);
    expect(tail.entries.map((entry) => entry.kind)).toEqual(["row", "bundle_changed"]);
    expect(tail.high_water_commit_seq).toBe(9);
  });
});
