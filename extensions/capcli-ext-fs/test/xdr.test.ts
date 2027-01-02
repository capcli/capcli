import { describe, expect, test } from "bun:test";
import { FsDiagError } from "../src/errno.core.js";
import { RecordReassembler, XdrReader, XdrWriter, encodeRecord } from "../src/xdr.wire.js";

const hex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

describe("xdr writer reader", () => {
  test("byte-exact encodings", () => {
    expect(hex(new XdrWriter().uint32(0x01020304).build())).toBe("01020304");
    expect(hex(new XdrWriter().int32(-2).build())).toBe("fffffffe");
    expect(hex(new XdrWriter().bool(true).bool(false).build())).toBe("0000000100000000");
    expect(hex(new XdrWriter().uint64(0x0102030405060708n).build())).toBe("0102030405060708");
    expect(hex(new XdrWriter().hyper(-1n).build())).toBe("ffffffffffffffff");
    expect(hex(new XdrWriter().string("ab").build())).toBe("0000000261620000");
    expect(hex(new XdrWriter().opaqueFixed(new Uint8Array([1, 2, 3])).build())).toBe("01020300");
    expect(hex(new XdrWriter().opaqueVariable(new Uint8Array([9])).build())).toBe("0000000109000000");
    expect(hex(new XdrWriter().array([1, 2], (writer, item) => writer.uint32(item)).build())).toBe("000000020000000100000002");
  });

  test("round trip all scalar kinds", () => {
    const bytes = new XdrWriter()
      .uint32(4294967295)
      .int32(-2147483648)
      .enum(17)
      .bool(true)
      .uint64(18446744073709551615n)
      .int64(-9223372036854775808n)
      .string("héllo")
      .opaqueVariable(new Uint8Array([5, 6, 7, 8, 9]))
      .array(["a", "bc"], (writer, item) => writer.string(item))
      .build();
    const reader = new XdrReader(bytes);
    expect(reader.uint32()).toBe(4294967295);
    expect(reader.int32()).toBe(-2147483648);
    expect(reader.enum()).toBe(17);
    expect(reader.bool()).toBe(true);
    expect(reader.uint64()).toBe(18446744073709551615n);
    expect(reader.int64()).toBe(-9223372036854775808n);
    expect(reader.string()).toBe("héllo");
    expect([...reader.opaqueVariable()]).toEqual([5, 6, 7, 8, 9]);
    expect(reader.array((item) => item.string())).toEqual(["a", "bc"]);
    reader.expectEnd();
  });

  test("truncation and overflow reject typed", () => {
    expect(() => new XdrReader(new Uint8Array([0, 0, 1])).uint32()).toThrow(FsDiagError);
    expect(() => new XdrReader(new XdrWriter().uint32(100).build()).opaqueVariable()).toThrow(FsDiagError);
    expect(() => new XdrReader(new XdrWriter().uint32(2).build()).bool()).toThrow(FsDiagError);
    expect(() => new XdrWriter().uint32(-1)).toThrow(FsDiagError);
    expect(() => new XdrWriter().uint64(-1n)).toThrow(FsDiagError);
    const reader = new XdrReader(new XdrWriter().uint32(1).uint32(2).build());
    reader.uint32();
    expect(() => reader.expectEnd()).toThrow(FsDiagError);
  });

  test("record marking fragments reassemble across chunk boundaries", () => {
    const payload = new TextEncoder().encode("0123456789abcdef");
    const wire = encodeRecord(payload, 5);
    const reassembler = new RecordReassembler(1024);
    const records: Uint8Array[] = [];
    for (const byte of wire) records.push(...reassembler.push(new Uint8Array([byte])));
    expect(records).toHaveLength(1);
    expect(new TextDecoder().decode(records[0] ?? new Uint8Array(0))).toBe("0123456789abcdef");
    const two = new RecordReassembler(1024);
    const both = two.push(new Uint8Array([...encodeRecord(payload), ...encodeRecord(payload)]));
    expect(both).toHaveLength(2);
  });

  test("record size cap rejects typed", () => {
    const reassembler = new RecordReassembler(4);
    expect(() => reassembler.push(encodeRecord(new Uint8Array(10)))).toThrow(FsDiagError);
  });
});
