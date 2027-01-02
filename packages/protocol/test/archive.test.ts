import { describe, expect, test } from "bun:test";
import { decodeBase64Pure, decodeTransportArchive, encodeTransportArchive } from "../src/index.js";

const transport = (paths: readonly string[], slice?: string) =>
  encodeTransportArchive({
    ...(slice !== undefined ? { slice } : {}),
    entries: paths.map((path) => ({ path, bytes: new TextEncoder().encode(path) })),
  });

describe("transport archive", () => {
  test("round-trips entries and slice", () => {
    const archive = {
      slice: "order",
      entries: [
        { path: "cells/order.ts", bytes: new TextEncoder().encode("export default 1;\n") },
        { path: "views/order.sql", bytes: new Uint8Array([0, 1, 2, 250, 251, 252]) },
        { path: "empty.txt", bytes: new Uint8Array(0) },
      ],
    };
    const decoded = decodeTransportArchive(encodeTransportArchive(archive));
    expect(decoded?.slice).toBe("order");
    expect(decoded?.entries.map((e) => e.path)).toEqual(["cells/order.ts", "empty.txt", "views/order.sql"]);
    expect(decoded?.entries.find((e) => e.path === "views/order.sql")?.bytes).toEqual(new Uint8Array([0, 1, 2, 250, 251, 252]));
  });

  test("decodeBase64Pure accepts canonical padding only", () => {
    expect(decodeBase64Pure("")).toEqual(new Uint8Array(0));
    expect(decodeBase64Pure("YQ==")).toEqual(new Uint8Array([97]));
    expect(decodeBase64Pure("YWI=")).toEqual(new Uint8Array([97, 98]));
    expect(decodeBase64Pure("YWJj")).toEqual(new Uint8Array([97, 98, 99]));
    for (const bad of ["YQ", "YQ=", "Y Q==", "YQ==\n", "Y===", "====", "YWJj=", "YW-J", "YW_J"]) {
      expect(() => decodeBase64Pure(bad)).toThrow("value is not valid base64");
    }
  });

  test("rejects null, corrupt, forbidden, and duplicate entries", () => {
    expect(decodeTransportArchive(undefined)).toBeUndefined();
    expect(() => decodeTransportArchive(null)).toThrow("must not be null");
    expect(() => decodeTransportArchive({ entries: [{ path: "a.ts", b64: "!!!" }] })).toThrow("value is not valid base64");
    expect(() => decodeTransportArchive({ entries: [{ path: "../outside.ts", b64: "" }] })).toThrow("forbidden archive path");
    expect(() =>
      decodeTransportArchive({
        entries: [
          { path: "cells/Orders.ts", b64: "" },
          { path: "cells/orders.ts", b64: "" },
        ],
      }),
    ).toThrow("duplicate archive path");
  });

  test("filter callback receives entries and slice before normalize", () => {
    const seen: string[] = [];
    const decoded = decodeTransportArchive(
      transport(["system.manifest", "cells/orders.ts", "modules/kb/cells/node.ts"], "kb"),
      (entries, slice) => {
        seen.push(...entries.map((entry) => entry.path), `slice=${slice}`);
        return entries.filter((entry) => entry.path === "system.manifest" || entry.path.startsWith(`modules/${slice}/`));
      },
    );
    expect(seen).toEqual(["system.manifest", "cells/orders.ts", "modules/kb/cells/node.ts", "slice=kb"]);
    expect(decoded?.slice).toBe("kb");
    expect(decoded?.entries.map((entry) => entry.path)).toEqual(["modules/kb/cells/node.ts", "system.manifest"]);
  });

  test("rejects malformed archive shape and slice_cell type", () => {
    expect(() => decodeTransportArchive("nope")).toThrow("invalid transport archive");
    expect(() => decodeTransportArchive({ entries: "nope" })).toThrow("invalid transport archive");
    expect(() => decodeTransportArchive({ slice_cell: 5, entries: [] })).toThrow("invalid transport archive slice_cell");
    expect(() => decodeTransportArchive({ entries: [{ path: "", b64: "" }] })).toThrow("corrupt transport archive entry");
    expect(() => decodeTransportArchive({ entries: [{ path: "a.txt" }] })).toThrow("corrupt transport archive entry");
    const sliced = decodeTransportArchive({ slice_cell: "orders", entries: [] });
    expect(sliced?.slice).toBe("orders");
    expect(sliced?.entries).toEqual([]);
    expect(encodeTransportArchive(sliced ?? { entries: [] })).toEqual({ slice_cell: "orders", entries: [] });
  });

  test("rejects absolute, backslash, and windows-device paths", () => {
    expect(() => decodeTransportArchive(transport(["/etc/passwd"]))).toThrow("forbidden archive path /etc/passwd");
    expect(() => decodeTransportArchive(transport(["modules\\kb\\cells\\node.ts"]))).toThrow("unsafe relative path");
    expect(() => decodeTransportArchive(transport(["cells/con.ts"]))).toThrow("forbidden archive path cells/con.ts");
  });

  test("file cap rejects 1025-entry crafted archives", () => {
    const paths = Array.from({ length: 1025 }, (_, i) => `cells/cell_${i}.ts`);
    expect(() => decodeTransportArchive(transport(paths))).toThrow("archive exceeds 1024 files");
  });
});
