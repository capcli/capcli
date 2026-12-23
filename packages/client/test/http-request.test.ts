import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { formatRawHttpResponse, parseRawHttpRequest } from "@capcli/protocol";
import { startRawHttpServer } from "@capcli/runtime";

const enc = new TextEncoder();

describe("raw http request parser", () => {
  test("absolute-uri, absent host, duplicate host, and smuggling are rejected", () => {
    const cases: readonly (readonly [string, number])[] = [
      ["POST http://evil.example/rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\n{}", 403],
      ["POST /rpc HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}", 403],
      ["POST /rpc HTTP/1.1\r\nHost: a\r\nHost: a\r\nContent-Length: 2\r\n\r\n{}", 403],
      ["POST /rpc HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{}", 400],
      ["POST //evil.example/rpc HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\n\r\n{}", 403],
      ["POST * HTTP/1.1\r\nHost: a\r\nContent-Length: 0\r\n\r\n", 403],
    ];
    for (const [raw, status] of cases) {
      const parsed = parseRawHttpRequest(enc.encode(raw), 1024);
      expect(parsed.kind).toBe("error");
      if (parsed.kind === "error") expect(parsed.status).toBe(status);
    }
  });

  test("chunked trailers and query path parse", () => {
    const parsed = parseRawHttpRequest(
      enc.encode(
        "POST /webhooks/res?x=1 HTTP/1.1\r\nHost: example.com\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Trailer: y\r\n\r\n",
      ),
      1024,
    );
    expect(parsed.kind).toBe("request");
    if (parsed.kind === "request") {
      expect(parsed.request.path).toBe("/webhooks/res");
      expect(new TextDecoder().decode(parsed.request.body)).toBe("{}");
    }
  });
});

describe("raw http server", () => {
  test("expect-continue, split packets, HEAD body suppression, ipv6 loopback", async () => {
    const server = startRawHttpServer(
      { hostname: "::1", port: 0, maxBodyBytes: 1024 },
      async (req) => ({ status: 200, headers: { "content-type": "text/plain" }, body: `echo:${new TextDecoder().decode(req.body)}` }),
      (status, message) => ({ status, body: message }),
      { parse: parseRawHttpRequest, format: formatRawHttpResponse },
    );
    try {
      const raw = (parts: readonly string[]): Promise<string> =>
        new Promise((resolve, reject) => {
          const socket = createConnection(server.port, "::1", async () => {
            for (const part of parts) {
              socket.write(part);
              await new Promise((r) => setTimeout(r, 20));
            }
          });
          let data = "";
          socket.on("data", (chunk) => {
            data += chunk.toString();
          });
          socket.on("end", () => resolve(data));
          socket.on("error", reject);
        });
      const continued = await raw([
        `POST /x HTTP/1.1\r\nHost: [::1]:${server.port}\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`,
        "{}",
      ]);
      expect(continued).toContain("100 Continue");
      expect(continued).toContain("echo:{}");
      const head = await raw([`HEAD /x HTTP/1.1\r\nHost: [::1]:${server.port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`]);
      expect(head).toContain("content-length: 5");
      expect(head).not.toContain("echo:");
    } finally {
      await server.stop();
    }
  });
});
