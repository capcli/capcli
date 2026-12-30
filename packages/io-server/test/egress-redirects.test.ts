import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { fetchWithHardenedRedirects } from "../src/http-egress.wire.js";

const roots: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(async () => {
  for (const server of servers) await server.stop(true);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
describe("egress redirects", () => {
  test("301 POST becomes GET and drops body same-origin", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname} body=${await req.text()}`);
        if (url.pathname === "/start") return new Response(null, { status: 301, headers: { location: "/end" } });
        return new Response("done");
      },
    });
    servers.push(server);
    const res = await fetchWithHardenedRedirects(
      {
        url: `http://127.0.0.1:${server.port}/start`,
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "secret-body",
        https_only: false,
        maxBytes: 4096,
        timeoutMs: 5_000,
      },
      { allow_loopback: true },
    );
    expect(res.body).toBe("done");
    expect(seen).toEqual(["POST /start body=secret-body", "GET /end body="]);
  });
  test("redirect loop hits limit typed", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: "/loop" } }),
    });
    servers.push(server);
    let code = "NO_ERROR";
    try {
      await fetchWithHardenedRedirects(
        { url: `http://127.0.0.1:${server.port}/loop`, method: "GET", headers: {}, https_only: false, maxBytes: 4096, timeoutMs: 5_000 },
        { allow_loopback: true },
      );
    } catch (err) {
      code = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });
});
