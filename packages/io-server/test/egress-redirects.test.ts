import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { fetchWithHardenedRedirects } from "../src/io.wire.js";

const roots: string[] = [];
const servers: Bun.Server<undefined>[] = [];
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
        max_bytes: 4096,
        timeout_ms: 5_000,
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
        { url: `http://127.0.0.1:${server.port}/loop`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
        { allow_loopback: true },
      );
    } catch (err) {
      code = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });
  test("authorize runs per hop, 303 turns HEAD into GET, and missing location is refused", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname}`);
        if (url.pathname === "/head") return new Response(null, { status: 303, headers: { location: "end" } });
        if (url.pathname === "/no-location") return new Response(null, { status: 302 });
        return new Response("landed");
      },
    });
    servers.push(server);
    const authorized: string[] = [];
    const res = await fetchWithHardenedRedirects(
      { url: `http://127.0.0.1:${server.port}/head`, method: "HEAD", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
      {
        allow_loopback: true,
        authorize: async (url, hop) => {
          authorized.push(`${hop}:${new URL(url).pathname}`);
        },
      },
    );
    expect(res.body).toBe("landed");
    expect(seen).toEqual(["HEAD /head", "GET /end"]);
    expect(authorized).toEqual(["0:/head", "1:/end"]);
    let code = "NO_ERROR";
    try {
      await fetchWithHardenedRedirects(
        {
          url: `http://127.0.0.1:${server.port}/no-location`,
          method: "GET",
          headers: {},
          https_only: false,
          max_bytes: 4096,
          timeout_ms: 5_000,
        },
        { allow_loopback: true },
      );
    } catch (err) {
      code = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });
  test("max_redirects zero and fractional values are refused typed", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 302, headers: { location: "/loop" } }),
    });
    servers.push(server);
    const codes: string[] = [];
    for (const maxRedirects of [0, 1.5, Number.NaN]) {
      try {
        await fetchWithHardenedRedirects(
          {
            url: `http://127.0.0.1:${server.port}/loop`,
            method: "GET",
            headers: {},
            https_only: false,
            max_bytes: 4096,
            timeout_ms: 5_000,
            max_redirects: maxRedirects,
          },
          { allow_loopback: true },
        );
        codes.push("NO_ERROR");
      } catch (err) {
        codes.push(err instanceof CapcliDomainError ? err.diagnostic.code : "RAW");
      }
    }
    expect(codes).toEqual([DiagCode.E_IO_SSRF, DiagCode.E_CONTRACT_VIOLATION, DiagCode.E_CONTRACT_VIOLATION]);
  });
});
