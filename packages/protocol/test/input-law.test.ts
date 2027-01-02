import { describe, expect, test } from "bun:test";
import {
  BUNDLE_FILE_RE,
  confinedTarget,
  findCliFlagSpec,
  isLoopbackHost,
  normalizeRpcAddrCore,
  parseBindAddr,
  parseSignalTarget,
  relativePathEscapes,
  sameSocketEndpoint,
  socketEndpointPath,
  validateCliFlagValueCore,
  validateSchemaNode,
} from "../src/index.js";
import type { SchemaNode } from "../src/index.js";

describe("partition key grammar", () => {
  test("accepts entity-style partition keys", () => {
    expect(parseSignalTarget("escrow_order:ord_900.checkout_submitted")).toEqual({
      kind: "cell",
      cell_id: "escrow_order",
      partition_key: "ord_900",
      msg_name: "checkout_submitted",
    });
    expect(parseSignalTarget("escrow_order:ORD-1.checkout_submitted").kind).toBe("cell");
    expect(parseSignalTarget("escrow_order:ord.1.checkout_submitted")).toEqual({
      kind: "cell",
      cell_id: "escrow_order",
      partition_key: "ord.1",
      msg_name: "checkout_submitted",
    });
  });

  test("rejects slash, dotdot, colon, and bidi-override partition keys", () => {
    for (const key of ["ord/1", "..", "ord..1", ".ord", "ord.", "ord:1", "ord\u202e1", "ord 1", "ord\u00001", ""]) {
      expect(() => parseSignalTarget(`escrow_order:${key}.checkout_submitted`)).toThrow("invalid cell reference");
    }
  });
});

describe("schema string control characters", () => {
  const schema: SchemaNode = {
    kind: "object",
    properties: { buyer_email: { kind: "primitive", primitive: "string", meta: {} } },
    required: ["buyer_email"],
    additional_properties: false,
    meta: {},
  };

  test("NUL and bidi override in a string field are schema errors", () => {
    expect(validateSchemaNode(schema, { buyer_email: "alice\u0000@acme.io" })).toEqual(["$.buyer_email: expected string"]);
    expect(validateSchemaNode(schema, { buyer_email: "alice\u202e@acme.io" })).toEqual(["$.buyer_email: expected string"]);
    expect(validateSchemaNode(schema, { buyer_email: "alice\u0007@acme.io" })).toEqual(["$.buyer_email: expected string"]);
  });

  test("ordinary strings and tab/newline text still validate", () => {
    expect(validateSchemaNode(schema, { buyer_email: "alice@acme.io" })).toEqual([]);
    expect(validateSchemaNode(schema, { buyer_email: "line one\nline\ttwo" })).toEqual([]);
  });
});

describe("bind address and loopback", () => {
  test("isLoopbackHost covers v4, v6, mapped, and localhost forms only", () => {
    for (const host of ["127.0.0.1", "127.5.0.9", "::1", "[::1]", "::ffff:127.0.0.1", "localhost", "api.localhost"])
      expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ["0.0.0.0", "192.168.1.1", "example.com", "localhost.evil.com", "::", "127.999.0.1"])
      expect(isLoopbackHost(host), host).toBe(false);
  });
  test("parseBindAddrCore reports protocol and gates https on allow_https", () => {
    expect(parseBindAddr("127.0.0.1:8080")).toEqual({ hostname: "127.0.0.1", port: 8080, path: "/", protocol: "http" });
    expect(parseBindAddr("https://example.com:8443/hooks", { allow_https: true }).protocol).toBe("https");
    expect(() => parseBindAddr("https://example.com:8443")).toThrow("unsupported rpc protocol");
  });
  test("BUNDLE_FILE_RE allows signature and vault refs, rejects other files", () => {
    for (const name of ["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json", "cells/order.js", "views/v1.sql"])
      expect(BUNDLE_FILE_RE.test(name), name).toBe(true);
    for (const name of ["../bundle.sig.json", "cells/order.ts", "secrets.json", "views/v1.js"])
      expect(BUNDLE_FILE_RE.test(name), name).toBe(false);
  });
});

describe("rpc addr grammar", () => {
  const winSock = "C:\\Users\\Realme Book\\AppData\\Local\\Temp\\capcli-rpc-amb-m0PDgf\\daemon.sock";

  test("accepts Windows socket paths in bare and unix:// forms on any host", () => {
    for (const raw of [
      winSock,
      "C:/Users/Realme Book/AppData/Local/Temp/capcli-rpc-amb-m0PDgf/daemon.sock",
      "c:\\state\\public\\capcli.sock",
      "C:\\daemon.sock",
      "C:\\Users\\Realme Book\\.capcli/public/capcli.sock",
      "dir\\daemon.sock",
      ".\\daemon.sock",
      "..\\daemon.sock",
      "./x.sock",
      "/tmp/x.sock",
      `unix://${winSock}`,
      "unix://C:/Users/Realme Book/daemon.sock",
      "unix:///tmp/x.sock",
      "unix://./x.sock",
    ])
      expect(normalizeRpcAddrCore(raw), raw).toBe(raw);
    expect(normalizeRpcAddrCore("unix:///C:/Users/daemon.sock")).toBe("unix://C:/Users/daemon.sock");
    expect(normalizeRpcAddrCore("unix:///C:\\Users\\daemon.sock")).toBe("unix://C:\\Users\\daemon.sock");
  });

  test("host:port forms stay host:port even when the path ends in .sock", () => {
    expect(normalizeRpcAddrCore("127.0.0.1:9/rpc")).toBe("http://127.0.0.1:9/rpc");
    expect(normalizeRpcAddrCore("host:8080/x.sock")).toBe("http://host:8080/x.sock");
    expect(normalizeRpcAddrCore("[::1]:8080/x.sock")).toBe("http://[::1]:8080/x.sock");
    expect(normalizeRpcAddrCore("https://example.com:8443/rpc", { allow_https: true })).toBe("https://example.com:8443/rpc");
    expect(() => normalizeRpcAddrCore("https://example.com:8443/rpc")).toThrow("no query, fragment, or credentials");
  });

  test("rejects non-.sock bare paths, drive-relative, UNC, credentials, query, and ambiguous host:port", () => {
    for (const raw of [
      "",
      "relative.sock",
      "C:\\Users\\daemon",
      "C:/Users/daemon.txt",
      "C:daemon.sock",
      "C:dir\\daemon.sock",
      "\\\\server\\share\\daemon.sock",
      "//server/share/daemon.sock",
      "\\daemon.sock",
      "dir\\.sock",
      "C:\\dir\\.sock",
      "C:\\x\\daemon.sock?y=1",
      "unix://C:\\x\\daemon.sock#f",
      "http://127.0.0.1:9/rpc?x=1",
      "http://user:pass@127.0.0.1:9/rpc",
      "unix://user@host/x.sock",
      "unix://user:pass@/x.sock",
      "unix://host:8080/x.sock",
      "unix://",
      "unix://C:",
      "unix://C:daemon.sock",
      "localhost:daemon.sock",
      "host:0",
      "host:65536",
      "host:8080:9090",
      "my host:8080",
      "http://127.0.0.1:9/my path",
      "http://127.0.0.1:9\\rpc",
      "C:\\x\\daem<on.sock",
      "C:\\x\\a:b\\daemon.sock",
      "C:\\dir.\\daemon.sock",
      "C:\\dir \\daemon.sock",
      "C:\\\\Users\\daemon.sock",
      "C:\\Users\\\\daemon.sock",
      "C:\\x\\daemon\t.sock",
      `C:\\${"a".repeat(110)}\\daemon.sock`,
    ])
      expect(() => normalizeRpcAddrCore(raw), raw).toThrow("no query, fragment, or credentials");
    expect(() => normalizeRpcAddrCore("ssh://host/path")).toThrow("ssh transport is not supported");
  });

  test("command-contract rpc_addr value rule shares the grammar", () => {
    for (const verb of ["init", "up", "status"] as const) {
      const spec = findCliFlagSpec(verb, "--rpc-addr");
      if (spec === undefined) throw new Error(`missing --rpc-addr spec for ${verb}`);
      expect(spec.value_rule).toBe("rpc_addr");
      expect(validateCliFlagValueCore(spec, winSock, verb)).toBe(winSock);
      expect(() => validateCliFlagValueCore(spec, "C:\\Users\\daemon", verb)).toThrow("<drive>:\\<dir>\\<name>.sock");
    }
  });

  test("socket endpoint identity spans unix://, separator, and drive-case spellings", () => {
    expect(socketEndpointPath(`unix://${winSock}`)).toBe(winSock);
    expect(socketEndpointPath("http://127.0.0.1:9/rpc")).toBeUndefined();
    expect(sameSocketEndpoint(winSock, "unix://c:/users/realme book/appdata/local/temp/capcli-rpc-amb-m0pdgf/daemon.sock")).toBe(true);
    expect(sameSocketEndpoint("/tmp/Capcli.sock", "/tmp/capcli.sock")).toBe(false);
    expect(sameSocketEndpoint(winSock, "http://127.0.0.1:9/rpc")).toBe(false);
  });
});

describe("confined relative paths", () => {
  test("relativePathEscapes judges .. segments, not .. prefixes, under both separators", () => {
    for (const rel of ["..foo.txt", "..foo/bar.txt", "..foo\\bar.txt", "sub/file.txt", "sub\\file.txt", "a/../b", "./x.txt"])
      expect(relativePathEscapes(rel, false), rel).toBe(false);
    for (const rel of [
      "../escape",
      "..\\escape",
      "a/../../escape",
      "a\\..\\..\\escape",
      ".. \\escape",
      "/escape",
      "\\escape",
      "C:\\escape",
      "C:escape",
    ])
      expect(relativePathEscapes(rel, false), rel).toBe(true);
    expect(relativePathEscapes("", true)).toBe(false);
    expect(relativePathEscapes("", false)).toBe(true);
    expect(relativePathEscapes(".", false)).toBe(true);
    expect(relativePathEscapes("a/..", true)).toBe(false);
  });

  test("confinedTarget posix-normalizes Windows and POSIX roots", () => {
    expect(confinedTarget("/srv/state", "public/capcli.sock")).toBe("/srv/state/public/capcli.sock");
    expect(confinedTarget("/", "a.txt")).toBe("/a.txt");
    expect(confinedTarget("/srv/a/../state/", "x.txt")).toBe("/srv/state/x.txt");
    expect(confinedTarget("C:\\Users\\Realme Book\\state", "public/capcli.sock")).toBe("C:/Users/Realme Book/state/public/capcli.sock");
    expect(confinedTarget("C:\\", "a.txt")).toBe("C:/a.txt");
    expect(confinedTarget("\\\\server\\share\\dir", "a.txt")).toBe("//server/share/dir/a.txt");
    expect(confinedTarget("\\\\?\\C:\\dir", "sub/a.txt")).toBe("\\\\?\\C:\\dir\\sub\\a.txt");
    expect(confinedTarget("/srv/state", "..foo.txt")).toBe("/srv/state/..foo.txt");
    expect(confinedTarget("..", "a.txt")).toBe("../a.txt");
    expect(() => confinedTarget("/srv/state", "../escape")).toThrow();
    expect(() => confinedTarget("/srv/state", "..\\escape")).toThrow();
    expect(() => confinedTarget("C:state", "a.txt")).toThrow("absolute path");
    expect(() => confinedTarget("", "a.txt")).toThrow("absolute path");
  });
});
