import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { startWebhookHttpServer } from "../src/webhook-http.wire.js";

const rawHttp = (port: number, request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });

const statusOf = (raw: string): number => Number(/HTTP\/1\.1 (\d+)/.exec(raw)?.[1] ?? 0);

describe("webhook and metrics host validation", () => {
  test("legit sender and metrics pass; evil host, origin, absent host rejected; absolute-uri authority ignored, host and auth still enforced", async () => {
    const seen: string[] = [];
    const server = await startWebhookHttpServer({
      addr: "127.0.0.1:0",
      onWebhook: async (resourceId, input) => {
        seen.push(`${resourceId}:${input.raw_body}`);
        return { http_status: 202, signal_id: "sig-1" };
      },
      onMetrics: () => "capcli_test 1\n",
      getMaxWebhookBytes: () => 1_048_576,
      deps: { nowMs: () => 1_700_000_000_000 },
      opts: { metrics_token: "metrics-token" },
    });
    try {
      const port = Number(server.addr.split(":").pop());
      const body = "{}";
      const legit = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(statusOf(legit)).toBe(202);
      expect(seen).toEqual(["res1:{}"]);
      const chunked = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: localhost:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
      );
      expect(statusOf(chunked)).toBe(202);
      const metrics = await rawHttp(
        port,
        `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer metrics-token\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(metrics)).toBe(200);
      expect(metrics).toContain("capcli_test 1");
      const bareMetrics = await rawHttp(
        port,
        `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: metrics-token\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(bareMetrics)).toBe(401);
      const evilHost = await rawHttp(port, `GET /metrics HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`);
      expect(statusOf(evilHost)).toBe(403);
      expect(evilHost).toContain("host header rejected");
      const origin = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(statusOf(origin)).toBe(403);
      const absentHost = await rawHttp(port, "GET /metrics HTTP/1.1\r\nConnection: close\r\n\r\n");
      expect(statusOf(absentHost)).toBe(400);
      expect(absentHost).not.toContain("capcli_test");
      const absoluteUri = await rawHttp(
        port,
        `GET http://evil.example/metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer metrics-token\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(absoluteUri)).toBe(200);
      expect(absoluteUri).toContain("capcli_test 1");
      const absoluteUriSpoofedHost = await rawHttp(
        port,
        `GET http://evil.example/metrics HTTP/1.1\r\nHost: evil.example:${port}\r\nAuthorization: Bearer metrics-token\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(absoluteUriSpoofedHost)).toBe(403);
      expect(absoluteUriSpoofedHost).toContain("host header rejected");
      expect(absoluteUriSpoofedHost).not.toContain("capcli_test");
      const absoluteUriNoAuth = await rawHttp(
        port,
        `GET http://evil.example/metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(absoluteUriNoAuth)).toBe(401);
      const absoluteUriOrigin = await rawHttp(
        port,
        `POST http://evil.example/webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(statusOf(absoluteUriOrigin)).toBe(403);
      expect(seen).toEqual(["res1:{}", "res1:{}"]);
    } finally {
      await server.stop();
    }
  });

  test("chunked streaming overflow is formatted 413; smuggling framing rejected pre-handler", async () => {
    const seen: string[] = [];
    const server = await startWebhookHttpServer({
      addr: "127.0.0.1:0",
      onWebhook: async (resourceId, input) => {
        seen.push(`${resourceId}:${input.raw_body}`);
        return { http_status: 202, signal_id: "sig-1" };
      },
      onMetrics: () => "capcli_test 1\n",
      getMaxWebhookBytes: () => 8,
      deps: { nowMs: () => 1_700_000_000_000 },
      opts: { metrics_token: "metrics-token" },
    });
    try {
      const port = Number(server.addr.split(":").pop());
      const overflow = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n9\r\n123456789\r\n0\r\n\r\n`,
      );
      expect(statusOf(overflow)).toBe(413);
      expect(overflow).toContain("payload too large");
      const dupContentLength = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nContent-Length: 5\r\nConnection: close\r\n\r\n{}`,
      );
      expect(statusOf(dupContentLength)).toBe(400);
      const lengthAndChunked = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
      );
      expect(statusOf(lengthAndChunked)).toBe(400);
      const badChunk = await rawHttp(
        port,
        `POST /webhooks/res1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nzz\r\n{}\r\n0\r\n\r\n`,
      );
      expect(statusOf(badChunk)).toBe(400);
      expect(seen).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test("metrics token does not authorize non-loopback webhook bind", async () => {
    await expect(
      startWebhookHttpServer({
        addr: "0.0.0.0:0",
        onWebhook: async () => ({ http_status: 202 }),
        onMetrics: () => "",
        getMaxWebhookBytes: () => 1_048_576,
        deps: { nowMs: () => 0 },
        opts: { metrics_token: "metrics-token" },
      }),
    ).rejects.toThrow("does not authorize a non-loopback webhook bind");
  });
});
