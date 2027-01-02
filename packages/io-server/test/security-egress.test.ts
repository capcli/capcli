import { afterAll, describe, expect, test } from "bun:test";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { fetchWithHardenedRedirects } from "../src/io.wire.js";

const servers: Bun.Server<undefined>[] = [];

const serve = (handler: (req: Request) => Response | Promise<Response>): string => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
};

const errorCode = async <T>(promise: Promise<T>): Promise<string> => {
  try {
    await promise;
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

const withEnv = async (values: Readonly<Record<string, string | undefined>>, fn: () => Promise<void>): Promise<void> => {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

afterAll(async () => {
  for (const server of servers) await server.stop(true);
});

describe("pinned egress transport", () => {
  test("dns rebinding sequence cannot change the pinned address", async () => {
    let hits = 0;
    let lookups = 0;
    const base = serve((req) => {
      hits += 1;
      return new Response(`host=${req.headers.get("host")}`);
    });
    const port = new URL(base).port;
    const lookup_fn = (hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]> => {
      lookups += 1;
      expect(hostname).toBe("rebind.test");
      return Promise.resolve(lookups === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "169.254.169.254", family: 4 }]);
    };
    const res = await fetchWithHardenedRedirects(
      { url: `http://rebind.test:${port}/`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
      { allow_loopback: true, lookup_fn },
    );
    expect(res.status).toBe(200);
    expect(res.body).toBe(`host=rebind.test:${port}`);
    expect(hits).toBe(1);
    expect(lookups).toBe(1);
  });

  test("mixed dns answers with one private address are refused before connecting", async () => {
    let hits = 0;
    const base = serve(() => {
      hits += 1;
      return new Response("ok");
    });
    const port = new URL(base).port;
    const code = await errorCode(
      fetchWithHardenedRedirects(
        { url: `http://mixed.test:${port}/`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
        {
          allow_loopback: true,
          lookup_fn: () =>
            Promise.resolve([
              { address: "127.0.0.1", family: 4 },
              { address: "169.254.169.254", family: 4 },
            ]),
        },
      ),
    );
    expect(code).toBe(DiagCode.E_IO_SSRF);
    expect(hits).toBe(0);
  });

  test("tries each validated address on connect refusal", async () => {
    const base = serve(() => new Response("second-address"));
    const port = new URL(base).port;
    const res = await fetchWithHardenedRedirects(
      { url: `http://multi.test:${port}/`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
      {
        allow_loopback: true,
        lookup_fn: () =>
          Promise.resolve([
            { address: "127.0.0.2", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ]),
      },
    );
    expect(res.body).toBe("second-address");
  });

  test("proxy environment is ignored by construction", async () => {
    const base = serve(() => new Response("direct"));
    await withEnv(
      {
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        http_proxy: "http://127.0.0.1:1",
        ALL_PROXY: "http://127.0.0.1:1",
      },
      async () => {
        const res = await fetchWithHardenedRedirects(
          { url: `${base}/`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
          { allow_loopback: true },
        );
        expect(res.body).toBe("direct");
      },
    );
  });

  test("https_only refuses http even on loopback", async () => {
    const base = serve(() => new Response("ok"));
    const code = await errorCode(
      fetchWithHardenedRedirects(
        { url: `${base}/`, method: "GET", headers: {}, https_only: true, max_bytes: 4096, timeout_ms: 5_000 },
        {
          allow_loopback: true,
        },
      ),
    );
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });
});

describe("redirect hardening", () => {
  test("redirect to cloud metadata address is refused", async () => {
    const base = serve(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    const code = await errorCode(
      fetchWithHardenedRedirects(
        { url: `${base}/`, method: "GET", headers: {}, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
        { allow_loopback: true },
      ),
    );
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });

  test("cross-origin redirect carrying auth headers is refused", async () => {
    const target = serve(() => new Response("target"));
    const base = serve(() => new Response(null, { status: 302, headers: { location: `${target}/` } }));
    const code = await errorCode(
      fetchWithHardenedRedirects(
        {
          url: `${base}/`,
          method: "GET",
          headers: { authorization: "Bearer secret-token-value" },
          https_only: false,
          max_bytes: 4096,
          timeout_ms: 5_000,
        },
        { allow_loopback: true },
      ),
    );
    expect(code).toBe(DiagCode.E_IO_SSRF);
  });

  test("cross-origin redirect carrying a body or cookie is refused before the target is hit", async () => {
    let targetHits = 0;
    const target = serve(() => {
      targetHits += 1;
      return new Response("target");
    });
    const bodyBase = serve(() => new Response(null, { status: 307, headers: { location: `${target}/` } }));
    const bodyCode = await errorCode(
      fetchWithHardenedRedirects(
        { url: `${bodyBase}/`, method: "POST", headers: {}, body: "payload", https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
        { allow_loopback: true },
      ),
    );
    expect(bodyCode).toBe(DiagCode.E_IO_SSRF);
    const cookieBase = serve(() => new Response(null, { status: 302, headers: { location: `${target}/` } }));
    const cookieCode = await errorCode(
      fetchWithHardenedRedirects(
        {
          url: `${cookieBase}/`,
          method: "GET",
          headers: { cookie: "session=abc" },
          https_only: false,
          max_bytes: 4096,
          timeout_ms: 5_000,
        },
        { allow_loopback: true },
      ),
    );
    expect(cookieCode).toBe(DiagCode.E_IO_SSRF);
    const protocolRelativeBase = serve(() => new Response(null, { status: 302, headers: { location: `//${new URL(target).host}/` } }));
    const protocolRelativeCode = await errorCode(
      fetchWithHardenedRedirects(
        {
          url: `${protocolRelativeBase}/`,
          method: "GET",
          headers: { authorization: "Bearer <redacted>" },
          https_only: false,
          max_bytes: 4096,
          timeout_ms: 5_000,
        },
        { allow_loopback: true },
      ),
    );
    expect(protocolRelativeCode).toBe(DiagCode.E_IO_SSRF);
    expect(targetHits).toBe(0);
  });

  test("same-origin redirect preserves auth and cross-origin GET without auth proceeds stripped", async () => {
    const target = serve((req) => new Response(`auth=${req.headers.get("authorization") ?? "absent"}`));
    const base = serve((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/same") return new Response(null, { status: 302, headers: { location: "/echo" } });
      if (pathname === "/echo") return new Response(`auth=${req.headers.get("authorization") ?? "absent"}`);
      return new Response(null, { status: 302, headers: { location: `${target}/` } });
    });
    const same = await fetchWithHardenedRedirects(
      {
        url: `${base}/same`,
        method: "GET",
        headers: { authorization: "Bearer keep-me" },
        https_only: false,
        max_bytes: 4096,
        timeout_ms: 5_000,
      },
      { allow_loopback: true },
    );
    expect(same.body).toBe("auth=Bearer keep-me");
    const cross = await fetchWithHardenedRedirects(
      { url: `${base}/cross`, method: "GET", headers: { "x-api-key": "" }, https_only: false, max_bytes: 4096, timeout_ms: 5_000 },
      { allow_loopback: true },
    );
    expect(cross.body).toBe("auth=absent");
  });
});
