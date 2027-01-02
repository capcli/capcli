import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { startPolicyHttpServer } from "@capcli/runtime";

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly target: string;
  readonly body: string;
}

const rawExchange = (port: number, host: string, parts: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    const socket = createConnection(port, host, async () => {
      for (const part of parts) {
        socket.write(part);
        await new Promise((done) => setTimeout(done, 20));
      }
    });
    let data = "";
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish();
    }, 3000);
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", finish);
    socket.on("error", finish);
  });

const statusesOf = (data: string): readonly number[] => [...data.matchAll(/HTTP\/1\.1 (\d+)/g)].map((match) => Number(match[1] ?? "0"));

const startEcho = (hostname: string) => {
  const seen: SeenRequest[] = [];
  const server = startPolicyHttpServer(
    { hostname, port: 0, max_body_bytes: 1024 },
    async (ctx) => {
      const body = new TextDecoder().decode(ctx.req.body);
      seen.push({ method: ctx.req.method, path: ctx.req.path, target: ctx.req.target, body });
      return { status: 200, headers: { "content-type": "text/plain" }, body: `echo:${body}` };
    },
    (status, message) => ({ status, body: message }),
  );
  return { server, seen };
};

describe("bun.serve http framing", () => {
  test("smuggling framing is bare 400 and handler is never called", async () => {
    const { server, seen } = startEcho("127.0.0.1");
    const host = `Host: 127.0.0.1:${server.port}`;
    try {
      const cases: readonly string[] = [
        `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nContent-Length: 5\r\nConnection: close\r\n\r\n{}`,
        `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
        `POST /x HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nzz\r\n{}\r\n0\r\n\r\n`,
        "POST /x HTTP/1.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        `OPTIONS * HTTP/1.1\r\n${host}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      ];
      for (const raw of cases) {
        const data = await rawExchange(server.port, "127.0.0.1", [raw]);
        expect(statusesOf(data)).toEqual([400]);
        expect(data).toContain("Connection: close");
      }
      expect(seen.length).toBe(0);
      const dupSame = await rawExchange(server.port, "127.0.0.1", [
        `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ]);
      expect(statusesOf(dupSame)).toEqual([200]);
      expect(seen).toEqual([{ method: "POST", path: "/x", target: "/x", body: "{}" }]);
    } finally {
      await server.stop();
    }
  });

  test("host and origin are enforced, absolute-uri authority is ignored", async () => {
    const { server, seen } = startEcho("127.0.0.1");
    const host = `Host: 127.0.0.1:${server.port}`;
    try {
      const rejected: readonly string[] = [
        `POST /x HTTP/1.1\r\nHost: evil.example:${server.port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        `POST /x HTTP/1.1\r\n${host}\r\n${host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        `POST http://evil.example/x HTTP/1.1\r\nHost: evil.example:${server.port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        `POST /x HTTP/1.1\r\n${host}\r\nOrigin: https://evil.example\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ];
      for (const raw of rejected) {
        const data = await rawExchange(server.port, "127.0.0.1", [raw]);
        expect(statusesOf(data)).toEqual([403]);
      }
      expect(seen.length).toBe(0);
      const absolute = await rawExchange(server.port, "127.0.0.1", [
        `POST http://evil.example/x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ]);
      expect(statusesOf(absolute)).toEqual([200]);
      const doubleSlash = await rawExchange(server.port, "127.0.0.1", [
        `POST //evil.example/x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ]);
      expect(statusesOf(doubleSlash)).toEqual([200]);
      expect(seen.map((entry) => entry.path)).toEqual(["/x", "//evil.example/x"]);
    } finally {
      await server.stop();
    }
  });

  test("chunked query path parses, trailers close the connection after 200", async () => {
    const { server, seen } = startEcho("127.0.0.1");
    const host = `Host: 127.0.0.1:${server.port}`;
    try {
      const plain = await rawExchange(server.port, "127.0.0.1", [
        `POST /webhooks/res?x=1 HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\nGET /next HTTP/1.1\r\n${host}\r\nConnection: close\r\n\r\n`,
      ]);
      expect(statusesOf(plain)).toEqual([200, 200]);
      expect(seen[0]).toEqual({ method: "POST", path: "/webhooks/res", target: "/webhooks/res?x=1", body: "{}" });
      expect(seen.length).toBe(2);
      const trailer = await rawExchange(server.port, "127.0.0.1", [
        `POST /webhooks/res?x=1 HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Trailer: y\r\n\r\nGET /next HTTP/1.1\r\n${host}\r\nConnection: close\r\n\r\n`,
      ]);
      expect(statusesOf(trailer)).toEqual([200, 400]);
      expect(trailer).toContain("Connection: close");
      expect(seen.length).toBe(3);
      expect(seen[2]).toEqual({ method: "POST", path: "/webhooks/res", target: "/webhooks/res?x=1", body: "{}" });
    } finally {
      await server.stop();
    }
  });

  test("streaming and declared body overflow are 413, handler is never called", async () => {
    const { server, seen } = startEcho("127.0.0.1");
    const host = `Host: 127.0.0.1:${server.port}`;
    try {
      const declared = await rawExchange(server.port, "127.0.0.1", [
        `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2048\r\nConnection: close\r\n\r\n${"a".repeat(2048)}`,
      ]);
      expect(statusesOf(declared)).toEqual([413]);
      const chunked = await rawExchange(server.port, "127.0.0.1", [
        `POST /x HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n800\r\n${"a".repeat(2048)}\r\n0\r\n\r\n`,
      ]);
      expect(statusesOf(chunked)).toEqual([413]);
      const split = await rawExchange(server.port, "127.0.0.1", [
        `POST /x HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n200\r\n${"a".repeat(512)}\r\n200\r\n${"a".repeat(512)}\r\n200\r\n${"a".repeat(512)}\r\n0\r\n\r\n`,
      ]);
      expect(statusesOf(split)).toEqual([413]);
      expect(seen.length).toBe(0);
      const atCap = await rawExchange(server.port, "127.0.0.1", [
        `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n${"a".repeat(1024)}`,
      ]);
      expect(statusesOf(atCap)).toEqual([200]);
      expect(seen.length).toBe(1);
      expect(seen[0]?.body.length).toBe(1024);
    } finally {
      await server.stop();
    }
  });

  test("expect-continue, split packets, HEAD body suppression, ipv6 loopback", async () => {
    const { server, seen } = startEcho("::1");
    try {
      const continued = await rawExchange(server.port, "::1", [
        `POST /x HTTP/1.1\r\nHost: [::1]:${server.port}\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`,
        "{}",
      ]);
      expect(continued).toContain("100 Continue");
      expect(continued).toContain("echo:{}");
      const head = await rawExchange(server.port, "::1", [
        `HEAD /x HTTP/1.1\r\nHost: [::1]:${server.port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      ]);
      expect(head.toLowerCase()).toContain("content-length: 5");
      expect(head).not.toContain("echo:");
      expect(seen.map((entry) => entry.method)).toEqual(["POST", "HEAD"]);
    } finally {
      await server.stop();
    }
  });
});
