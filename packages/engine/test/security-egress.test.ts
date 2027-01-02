import { afterAll, describe, expect, test } from "bun:test";
import { CapcliDomainError, DiagCode, isBlockedIp } from "@capcli/protocol";
import type { S3Deps } from "../src/engine.types.js";
import { readS3CredentialsFromEnv, s3GetObject, s3PutObject } from "../src/mirror.wire.js";

const s3Deps = (): S3Deps => ({ credentials: readS3CredentialsFromEnv(), now_ms: () => 1_700_000_000_000 });

const servers: ReturnType<typeof Bun.serve>[] = [];

const serve = (handler: (req: Request) => Response | Promise<Response>): string => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
};

const error_code = async <T>(promise: Promise<T>): Promise<string> => {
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
    expect(blocked.filter((ip) => !isBlockedIp(ip))).toEqual([]);
    expect(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"].filter((ip) => isBlockedIp(ip))).toEqual([]);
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
    await withEnv({ AWS_ACCESS_KEY_ID: "test-access", AWS_SECRET_ACCESS_KEY: "test-secret" }, async () => {
      const etag = await s3PutObject(`${base}/bucket/key.bin`, {}, new TextEncoder().encode("payload-bytes"), s3Deps());
      expect(etag).toBe('"abc"');
      const got = await s3GetObject(`${base}/bucket/key.bin`, {}, s3Deps());
      expect(new TextDecoder().decode(got?.bytes ?? new Uint8Array())).toBe("payload-bytes");
      expect(sawAuth.startsWith("AWS4-HMAC-SHA256")).toBe(true);
    });
  });

  test("s3 redirect responses and public http endpoints are refused", async () => {
    const base = serve(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    await withEnv({ AWS_ACCESS_KEY_ID: "test-access", AWS_SECRET_ACCESS_KEY: "test-secret" }, async () => {
      expect(await error_code(s3GetObject(`${base}/bucket/key.bin`, {}, s3Deps()))).toBe(DiagCode.E_IO_SSRF);
    });
    await withEnv(
      {
        AWS_ACCESS_KEY_ID: "test-access",
        AWS_SECRET_ACCESS_KEY: "test-secret",
        S3_ENDPOINT: "http://storage.example.com",
        AWS_ENDPOINT_URL_S3: undefined,
      },
      async () => {
        expect(await error_code(s3GetObject("s3://bucket/key.bin", {}, s3Deps()))).toBe(DiagCode.E_IO_SSRF);
        expect(await error_code(s3GetObject("http://storage.example.com/bucket/key.bin", {}, s3Deps()))).toBe(DiagCode.E_IO_SSRF);
      },
    );
  });
});
