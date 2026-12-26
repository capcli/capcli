import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegistryViewEntry } from "@capcli/protocol";
import { DiagCode, assertBlobMimeMatches } from "@capcli/protocol";
import { readFileBytes, readWorktreeBlobBytes } from "@capcli/runtime";
import { parseAfterCursorCore } from "../src/args.core.js";
import { getDefaultViewEntryCore } from "../src/default-views.core.js";
import { receiptOutResult } from "../src/receipt.core.js";
import { mergeFenceFieldsCore, scalarFenceColsCore } from "../src/sync-entity-policy.core.js";

const enc = new TextEncoder();

const priorityEntry: RegistryViewEntry = {
  key_col: "order_id",
  priority_col: "risk_rank",
  optional_params: ["status_filter"],
  fence_cols: ["status", "json_state"],
  columns: [
    { name: "order_id", type: "string", field_class: "key" },
    { name: "risk_rank", type: "int", field_class: "semantic" },
    { name: "status", type: "string", field_class: "semantic" },
    { name: "json_state", type: "json", field_class: "semantic" },
  ],
};

describe("blob mime sniffing rejects declared/content mismatch", () => {
  test("text declared as pdf or json is rejected typed", () => {
    expect(() => assertBlobMimeMatches(enc.encode("root:x:0:0:"), "application/pdf")).toThrow(/blob mime mismatch/);
    expect(() => assertBlobMimeMatches(enc.encode("hello"), "application/json")).toThrow(/blob mime mismatch/);
    expect(() => assertBlobMimeMatches(enc.encode(""), "application/pdf")).toThrow(/blob mime mismatch/);
  });
  test("matching magic, json, text, zip-family, and generic octet-stream pass", () => {
    expect(() => assertBlobMimeMatches(enc.encode("%PDF-1.4\n"), "application/pdf")).not.toThrow();
    expect(() => assertBlobMimeMatches(enc.encode('{"a":1}'), "application/json")).not.toThrow();
    expect(() => assertBlobMimeMatches(enc.encode("hello\n"), "text/plain")).not.toThrow();
    expect(() => assertBlobMimeMatches(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), "application/epub+zip")).not.toThrow();
    expect(() => assertBlobMimeMatches(enc.encode("%PDF-1.4\n"), "application/octet-stream")).not.toThrow();
  });
  test("binary declared as text and pdf declared as png are rejected", () => {
    expect(() => assertBlobMimeMatches(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "text/plain")).toThrow(
      /blob mime mismatch/,
    );
    expect(() => assertBlobMimeMatches(enc.encode("%PDF-1.4\n"), "image/png")).toThrow(/sniffs as application\/pdf/);
    expect(() => assertBlobMimeMatches(enc.encode("%PDF-1.4\n"), "text/plain")).toThrow(/blob mime mismatch/);
  });
});

describe("blob source regular-file enforcement", () => {
  test("FIFO and symlink sources reject promptly instead of hanging", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-blob-src-"));
    const outside = mkdtempSync(join(tmpdir(), "capcli-blob-outside-"));
    try {
      writeFileSync(join(dir, "real.pdf"), "%PDF-1.4\n");
      writeFileSync(join(outside, "secret.pdf"), "%PDF-1.4\n");
      mkdirSync(join(dir, "subdir"));
      // Directory sources are not regular files on any platform.
      expect(() => readFileBytes(join(dir, "subdir"))).toThrow(/not a regular file/);
      if (process.platform !== "win32") {
        // FIFOs do not exist on win32; there is no mkfifo to gate around.
        expect(spawnSync("mkfifo", [join(dir, "pipe.pdf")]).status).toBe(0);
        expect(() => readWorktreeBlobBytes("pipe.pdf", dir)).toThrow(/not a regular file/);
        expect(() => readFileBytes(join(dir, "pipe.pdf"))).toThrow(/not a regular file/);
      }
      let linked = false;
      try {
        symlinkSync(join(dir, "real.pdf"), join(dir, "link.pdf"));
        linked = true;
      } catch (err) {
        // win32 file symlinks need privilege or Developer Mode (EPERM).
        // Junctions need neither and still exercise confinement below.
        if (process.platform !== "win32") throw err;
      }
      if (linked) expect(() => readWorktreeBlobBytes("link.pdf", dir)).toThrow(/symlink forbidden/);
      else {
        symlinkSync(outside, join(dir, "linkdir"), "junction");
        expect(() => readWorktreeBlobBytes("linkdir/secret.pdf", dir)).toThrow(/escapes the workspace|symlink forbidden/);
      }
      expect(() => readWorktreeBlobBytes("/etc/passwd", dir)).toThrow(/relative path/);
      expect(() => readWorktreeBlobBytes("C:\\Windows\\win.ini", dir)).toThrow(/relative path/);
      expect(() => readWorktreeBlobBytes("../outside.pdf", dir)).toThrow(/relative path/);
      expect(readWorktreeBlobBytes("real.pdf", dir).byteLength).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("fields projection slices before caps", () => {
  test("json fence cols are not auto-merged into an explicit fields projection", () => {
    expect(scalarFenceColsCore(priorityEntry)).toEqual(["status"]);
    expect(mergeFenceFieldsCore(["status"], priorityEntry)).toEqual(["status"]);
    expect(mergeFenceFieldsCore(["order_id"], priorityEntry)).toEqual(["order_id", "status"]);
    expect(mergeFenceFieldsCore(undefined, priorityEntry)).toBeUndefined();
  });
  test("cell_state default view declares typed params and json fence col", () => {
    const entry = getDefaultViewEntryCore("cell_state");
    expect(entry.params).toEqual([
      { name: "cell_type", type: "string", optional: false },
      { name: "partition_key", type: "string", optional: true },
    ]);
    expect(mergeFenceFieldsCore(["status"], entry)).toEqual(["status", "taint"]);
  });
});

describe("after cursor validation", () => {
  test("priority view requires composite next_cursor and binds priority", () => {
    expect(parseAfterCursorCore("escrow_queue", priorityEntry, "1:ord_big")).toEqual({ key: "ord_big", priority: 1 });
    expect(parseAfterCursorCore("escrow_queue", priorityEntry, "-2:ord:x")).toEqual({ key: "ord:x", priority: -2 });
    expect(() => parseAfterCursorCore("escrow_queue", priorityEntry, "bogus_cursor_xyz")).toThrow(/priority view escrow_queue/);
  });
  test("numeric key view rejects non-numeric cursor; string key passes through as keyset position", () => {
    const numericEntry: RegistryViewEntry = {
      key_col: "seq",
      optional_params: [],
      fence_cols: [],
      columns: [{ name: "seq", type: "int", field_class: "key" }],
    };
    expect(parseAfterCursorCore("seqs", numericEntry, "42")).toEqual({ key: "42", priority: undefined });
    expect(() => parseAfterCursorCore("seqs", numericEntry, "bogus")).toThrow(/numeric seq/);
    const cellState = getDefaultViewEntryCore("cell_state");
    expect(parseAfterCursorCore("cell_state", cellState, "ord_big")).toEqual({ key: "ord_big", priority: undefined });
    expect(parseAfterCursorCore("cell_state", cellState, undefined)).toEqual({ key: undefined, priority: undefined });
  });
});

describe("out receipt replaces delivered payload locally", () => {
  const result = {
    ok: true as const,
    verb: "inspect" as const,
    stateModified: false,
    data: { view: "cell_state" },
    entities: [{ partition_key: "ord_big" }],
    syncFrame: { kind: "snapshot" as const, token: "tok:1", text: "huge", json: '{"huge":true}' },
    nextCommand: "capcli status",
  };
  test("local out delivers receipt only, preserving sync token in json", () => {
    const receipt = receiptOutResult(result, { out: "big.json" }, false);
    expect(receipt.data).toEqual({ out: "big.json" });
    expect(receipt.entities).toBeUndefined();
    expect(receipt.syncFrame?.text).toBe('out="big.json"');
    expect(JSON.parse(receipt.syncFrame?.json ?? "{}")).toEqual({ out: "big.json", token: "tok:1" });
  });
  test("remote mode and failures keep the full frame for transport/stdout error handling", () => {
    expect(receiptOutResult(result, { out: "big.json" }, true)).toBe(result);
    const failed = { ...result, ok: false as const, failure: { code: DiagCode.E_WAIT_PARKED, exitCode: 6 as const, remedy: "parked" } };
    expect(receiptOutResult(failed, { out: "big.json" }, false)).toBe(failed);
    expect(receiptOutResult(result, {}, false)).toBe(result);
  });
});
