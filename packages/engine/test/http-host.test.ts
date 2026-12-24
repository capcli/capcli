import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { startBunWebhookServerAdapter } from "../src/http.adapter.js";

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
  test("legit sender and metrics pass; evil host, origin, absent host, absolute-uri rejected", async () => {
    const seen: string[] = [];
    const server = await startBunWebhookServerAdapter({
      addr: "127.0.0.1:0",
      onWebhook: async (resourceId, input) => {
        seen.push(`${resourceId}:${input.raw_body}`);
        return { http_status: 202, signal_id: "sig-1" };
      },
      onMetrics: () => "capcli_test 1\n",
      getMaxWebhookBytes: () => 1_048_576,
      deps: {
        readCappedStream: async () => new Uint8Array(),
        nowMs: () => 1_700_000_000_000,
      },
      opts: { metricsBearerToken: "metrics-token" },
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
      expect(statusOf(absentHost)).toBe(403);
      expect(absentHost).toContain("host header rejected");
      const absoluteUri = await rawHttp(
        port,
        `GET http://evil.example/metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer metrics-token\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(absoluteUri)).toBe(403);
    } finally {
      await server.stop();
    }
  });

  test("metrics token does not authorize non-loopback webhook bind", async () => {
    await expect(
      startBunWebhookServerAdapter({
        addr: "0.0.0.0:0",
        onWebhook: async () => ({ http_status: 202 }),
        onMetrics: () => "",
        getMaxWebhookBytes: () => 1_048_576,
        deps: { readCappedStream: async () => new Uint8Array(), nowMs: () => 0 },
        opts: { metricsBearerToken: "metrics-token" },
      }),
    ).rejects.toThrow("does not authorize a non-loopback webhook bind");
  });
});
