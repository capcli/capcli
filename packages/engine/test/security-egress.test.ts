import { afterAll, describe, expect, test } from "bun:test";
import { CapcliDomainError, isBlockedIpCore } from "@capcli/protocol";
import { assertRedirectAllowedAdapter, fetchWithHardenedRedirectsAdapter } from "../src/http-egress.adapter.js";
import { assertSafeIpLiteralCore } from "../src/io.core.js";
import { s3GetObject, s3PutObject } from "../src/s3.wire.js";
import { readCappedStreamAdapter } from "../src/stream.adapter.js";

const DEPS = { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter };
const servers: ReturnType<typeof Bun.serve>[] = [];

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

const syncErrorCode = <T>(fn: () => T): string => {
  try {
    fn();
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

describe("ssrf ip ranges", () => {
  test("blocks special-purpose ipv4 and ipv6 ranges", () => {
    const blocked = [
      "192.31.196.1",
      "192.52.193.1",
      "192.88.99.1",
      "192.175.48.1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::1",
      "2001:db8::1",
      "100::1",
      "fec0::1",
      "feff::1",
      "fe80::1%eth0",
      "::ffff:169.254.169.254",
      "169.254.169.254",
    ];
    expect(blocked.filter((ip) => !isBlockedIpCore(ip))).toEqual([]);
    expect(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"].filter((ip) => isBlockedIpCore(ip))).toEqual([]);
  });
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
    const lookupFn = (hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]> => {
      lookups += 1;
      expect(hostname).toBe("rebind.test");
      return Promise.resolve(lookups === 1 ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "169.254.169.254", family: 4 }]);
    };
    const res = await fetchWithHardenedRedirectsAdapter(
      { url: `http://rebind.test:${port}/`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
      DEPS,
      { allowLoopback: true, lookupFn },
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
      fetchWithHardenedRedirectsAdapter(
        { url: `http://mixed.test:${port}/`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
        DEPS,
        {
          allowLoopback: true,
          lookupFn: () =>
            Promise.resolve([
              { address: "127.0.0.1", family: 4 },
              { address: "169.254.169.254", family: 4 },
            ]),
        },
      ),
    );
    expect(code).toBe("E_IO_SSRF");
    expect(hits).toBe(0);
  });

  test("tries each validated address on connect refusal", async () => {
    const base = serve(() => new Response("second-address"));
    const port = new URL(base).port;
    const res = await fetchWithHardenedRedirectsAdapter(
      { url: `http://multi.test:${port}/`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
      DEPS,
      {
        allowLoopback: true,
        lookupFn: () =>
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
        const res = await fetchWithHardenedRedirectsAdapter(
          { url: `${base}/`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
          DEPS,
          { allowLoopback: true },
        );
        expect(res.body).toBe("direct");
      },
    );
  });

  test("httpsOnly refuses http even on loopback", async () => {
    const base = serve(() => new Response("ok"));
    const code = await errorCode(
      fetchWithHardenedRedirectsAdapter(
        { url: `${base}/`, method: "GET", headers: {}, httpsOnly: true, maxBytes: 4096, timeoutMs: 5_000 },
        DEPS,
        { allowLoopback: true },
      ),
    );
    expect(code).toBe("E_IO_SSRF");
  });
});

describe("redirect hardening", () => {
  test("redirect to cloud metadata address is refused", async () => {
    const base = serve(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    const code = await errorCode(
      fetchWithHardenedRedirectsAdapter(
        { url: `${base}/`, method: "GET", headers: {}, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
        DEPS,
        { allowLoopback: true },
      ),
    );
    expect(code).toBe("E_IO_SSRF");
  });

  test("cross-origin redirect carrying auth headers is refused", async () => {
    const target = serve(() => new Response("target"));
    const base = serve(() => new Response(null, { status: 302, headers: { location: `${target}/` } }));
    const code = await errorCode(
      fetchWithHardenedRedirectsAdapter(
        {
          url: `${base}/`,
          method: "GET",
          headers: { authorization: "Bearer secret-token-value" },
          httpsOnly: false,
          maxBytes: 4096,
          timeoutMs: 5_000,
        },
        DEPS,
        { allowLoopback: true },
      ),
    );
    expect(code).toBe("E_IO_SSRF");
  });

  test("cross-origin redirect carrying a body is refused and downgrade is refused", () => {
    expect(
      syncErrorCode(() => assertRedirectAllowedAdapter(new URL("https://a.example/"), new URL("https://b.example/"), 307, {}, "payload")),
    ).toBe("E_IO_SSRF");
    expect(
      syncErrorCode(() => assertRedirectAllowedAdapter(new URL("https://a.example/"), new URL("http://a.example/"), 302, {}, undefined)),
    ).toBe("E_IO_SSRF");
    expect(
      syncErrorCode(() =>
        assertRedirectAllowedAdapter(
          new URL("https://a.example/"),
          new URL("https://b.example/"),
          302,
          { cookie: "session=abc" },
          undefined,
        ),
      ),
    ).toBe("E_IO_SSRF");
  });

  test("same-origin redirect preserves auth and cross-origin GET without auth proceeds stripped", async () => {
    const target = serve((req) => new Response(`auth=${req.headers.get("authorization") ?? "absent"}`));
    const base = serve((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/same") return new Response(null, { status: 302, headers: { location: "/echo" } });
      if (pathname === "/echo") return new Response(`auth=${req.headers.get("authorization") ?? "absent"}`);
      return new Response(null, { status: 302, headers: { location: `${target}/` } });
    });
    const same = await fetchWithHardenedRedirectsAdapter(
      {
        url: `${base}/same`,
        method: "GET",
        headers: { authorization: "Bearer keep-me" },
        httpsOnly: false,
        maxBytes: 4096,
        timeoutMs: 5_000,
      },
      DEPS,
      { allowLoopback: true },
    );
    expect(same.body).toBe("auth=Bearer keep-me");
    const cross = await fetchWithHardenedRedirectsAdapter(
      { url: `${base}/cross`, method: "GET", headers: { "x-api-key": "" }, httpsOnly: false, maxBytes: 4096, timeoutMs: 5_000 },
      DEPS,
      { allowLoopback: true },
    );
    expect(cross.body).toBe("auth=absent");
  });
});

describe("s3 pinned transport", () => {
  test("put and get roundtrip through a loopback endpoint with signed headers", async () => {
    const store = new Map<string, Uint8Array>();
    let sawAuth = "";
    const base = serve(async (req) => {
      sawAuth = req.headers.get("authorization") ?? "";
      const { pathname } = new URL(req.url);
      if (req.method === "PUT") {
        store.set(pathname, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { status: 200, headers: { etag: '"abc"' } });
      }
      const bytes = store.get(pathname);
      return bytes === undefined
        ? new Response("missing", { status: 404 })
        : new Response(Buffer.from(bytes), { headers: { etag: '"abc"' } });
    });
    await withEnv(
      { AWS_ACCESS_KEY_ID: "test-access", AWS_SECRET_ACCESS_KEY: "test-secret" },
      async () => {
        const etag = await s3PutObject(`${base}/bucket/key.bin`, {}, new TextEncoder().encode("payload-bytes"));
        expect(etag).toBe('"abc"');
        const got = await s3GetObject(`${base}/bucket/key.bin`);
        expect(new TextDecoder().decode(got?.bytes ?? new Uint8Array())).toBe("payload-bytes");
        expect(sawAuth.startsWith("AWS4-HMAC-SHA256")).toBe(true);
      },
    );
  });

  test("s3 redirect responses and public http endpoints are refused", async () => {
    const base = serve(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    await withEnv(
      { AWS_ACCESS_KEY_ID: "test-access", AWS_SECRET_ACCESS_KEY: "test-secret" },
      async () => {
        expect(await errorCode(s3GetObject(`${base}/bucket/key.bin`))).toBe("E_IO_SSRF");
      },
    );
    await withEnv(
      {
        AWS_ACCESS_KEY_ID: "test-access",
        AWS_SECRET_ACCESS_KEY: "test-secret",
        S3_ENDPOINT: "http://storage.example.com",
        AWS_ENDPOINT_URL_S3: undefined,
      },
      async () => {
        expect(await errorCode(s3GetObject("s3://bucket/key.bin"))).toBe("E_IO_SSRF");
        expect(await errorCode(s3GetObject("http://storage.example.com/bucket/key.bin"))).toBe("E_IO_SSRF");
      },
    );
  });
});
