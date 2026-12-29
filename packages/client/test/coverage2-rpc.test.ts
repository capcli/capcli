import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenSocket } from "@capcli/runtime";
import { invokeHttpRpc } from "../src/rpc-http-client.wire.js";
import { invokeRpcUnixSocket } from "../src/rpc-socket-client.wire.js";

const TEST_CA_CERT = `-----BEGIN CERTIFICATE-----
MIIBZzCCAQ2gAwIBAgICEAAwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOY2FwY2xp
LXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAZMRcwFQYD
VQQDDA5jYXBjbGktdGVzdC1jYTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABHc3
91Vm34gl9YIz9OEbI9tB8OtySoHnrG70aiQjwi/8oDVohB/VH3EfAg8QuaN5f0WI
c9rfTLXat/Vu3Y8UIuqjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/
BAQDAgEGMB0GA1UdDgQWBBSQ0JzXgv6NwLN5CgSjSXt0nuY45TAKBggqhkjOPQQD
AgNIADBFAiEAwrtUJ+dPy67PgklaX4vImPPBqwPRmH51sHHwNdefF4QCIEN3slvF
9F5kA6cs+Hp7z2iUUidiLOlRWnKal9ONFYY+
-----END CERTIFICATE-----
`;
const TEST_SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIBsTCCAVagAwIBAgICEAEwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOY2FwY2xp
LXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAUMRIwEAYD
VQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQOZNS0tVmH
mxBjG9xqBHIJJZdBxYITaxJ06mw/L8cMZJTTF8Gft3fcgAnWFMwyCLS7hXZfETT+
A9wibzLGsl7ao4GSMIGPMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMBMG
A1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGHBH8AAAGCCWxvY2FsaG9zdDAd
BgNVHQ4EFgQUd/BZfYClVSdP4Uk4sexaRmWTshwwHwYDVR0jBBgwFoAUkNCc14L+
jcCzeQoEo0l7dJ7mOOUwCgYIKoZIzj0EAwIDSQAwRgIhAJLH97f7iRuYis9VLa+e
Vnn8L2Y+XMqN9xV98GK8DdXAAiEAiVFbNEeDepyaN6RLGGN8l9SNbJNkQMmfo2Gx
VyaBFiU=
-----END CERTIFICATE-----
`;
const TEST_SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgV/Fc0fvnrAUXIQyd
LfqoK9iNJzvBIXOqOUCwfD7dzeChRANCAAQOZNS0tVmHmxBjG9xqBHIJJZdBxYIT
axJ06mw/L8cMZJTTF8Gft3fcgAnWFMwyCLS7hXZfETT+A9wibzLGsl7a
-----END PRIVATE KEY-----
`;
const TEST_CLIENT_CERT = `-----BEGIN CERTIFICATE-----
MIIBlzCCATygAwIBAgICEAIwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOY2FwY2xp
LXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAYMRYwFAYD
VQQDDA1jYXBjbGktY2xpZW50MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEqMbh
ewyYSTb5jJ1sd0mKnVQxOvUD1yYFwNDXjLrVMRG/Ft+YwP79WYoo34v4LoU4FAXX
M8+tY/W8Wk3VoGVpy6N1MHMwDAYDVR0TAQH/BAIwADAOBgNVHQ8BAf8EBAMCB4Aw
EwYDVR0lBAwwCgYIKwYBBQUHAwIwHQYDVR0OBBYEFDMuCWOtHu3bxtS6HJWhfwlj
6wMFMB8GA1UdIwQYMBaAFJDQnNeC/o3As3kKBKNJe3Se5jjlMAoGCCqGSM49BAMC
A0kAMEYCIQDooJOMveIOLCWyZgKpMsiKDQoxfDNwBdTC+fvquLax3QIhAMoCDo11
idIFlgcTvR7+WBxxl9sdvYwaAOxE0JyEV+/Y
-----END CERTIFICATE-----
`;
const TEST_CLIENT_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgAgR2HAyHukO3lk/G
+U2sbfX2sPz81hJcZwmaic3WD6mhRANCAASoxuF7DJhJNvmMnWx3SYqdVDE69QPX
JgXA0NeMutUxEb8W35jA/v1Ziijfi/guhTgUBdczz61j9bxaTdWgZWnL
-----END PRIVATE KEY-----
`;

const TLS_ENV = ["CAPCLI_RPC_CA", "CAPCLI_RPC_CERT", "CAPCLI_RPC_KEY"] as const;
const savedTlsEnv = new Map<string, string | undefined>();
const setTlsEnv = (key: string, value: string | undefined): void => {
  if (!savedTlsEnv.has(key)) savedTlsEnv.set(key, process.env[key]);
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
};
afterEach(() => {
  for (const key of TLS_ENV) {
    const saved = savedTlsEnv.get(key);
    if (saved === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = saved;
  }
  savedTlsEnv.clear();
});

const makeDir = (): string => mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-cov2rpc-"));
const cleanupDirs = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
};

describe("http rpc token framing", () => {
  test("permit_token, authHeader and args.permit all become bearer", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        seen.push(req.headers.get("authorization") ?? "<none>");
        return new Response(JSON.stringify({ outcome: "OK" }), { headers: { "content-type": "application/json" } });
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${server.port}/rpc`;
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ permit_token: `Bearer ${"alpha1"}` }))).toContain("OK");
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ permit_token: "bravo2" }))).toContain("OK");
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ input: { authHeader: `Bearer ${"charlie3"}` } }))).toContain("OK");
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ input: { args: { permit: "delta4" } } }))).toContain("OK");
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ input: { args: {} } }))).toContain("OK");
      expect(await invokeHttpRpc(endpoint, "not json")).toContain("OK");
      expect(await invokeHttpRpc(endpoint, JSON.stringify([1, 2]))).toContain("OK");
      expect(seen).toEqual([
        `Bearer ${"alpha1"}`,
        `Bearer ${"bravo2"}`,
        `Bearer ${"charlie3"}`,
        `Bearer ${"delta4"}`,
        "<none>",
        "<none>",
        "<none>",
      ]);
    } finally {
      await server.stop(true);
    }
  });
  test("typed error body passes through, untyped 500 maps upstream", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = await req.text();
        if (body.includes("typed")) return new Response(JSON.stringify({ outcome: "ERROR", error: { code: "E_X" } }), { status: 403 });
        if (body.includes("ok-outcome")) return new Response(JSON.stringify({ outcome: "OK" }), { status: 500 });
        return new Response("plain explosion", { status: 500 });
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${server.port}/rpc`;
      expect(await invokeHttpRpc(endpoint, JSON.stringify({ cmd: "typed" }))).toContain("ERROR");
      await expect(invokeHttpRpc(endpoint, JSON.stringify({ cmd: "ok-outcome" }))).rejects.toThrow("returned HTTP 500");
      await expect(invokeHttpRpc(endpoint, JSON.stringify({ cmd: "plain" }))).rejects.toThrow("returned HTTP 500");
    } finally {
      await server.stop(true);
    }
  });
  test("slow endpoint with wait deadline maps to txn timeout", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        await Bun.sleep(600);
        return new Response(JSON.stringify({ outcome: "OK" }));
      },
    });
    try {
      const endpoint = `http://127.0.0.1:${server.port}/rpc`;
      await expect(invokeHttpRpc(endpoint, "{}", { timeoutMs: 120, waitDeadline: true })).rejects.toThrow("emit --wait exceeded");
      await expect(invokeHttpRpc(endpoint, "{}", { timeoutMs: 120 })).rejects.toThrow();
    } finally {
      await server.stop(true);
    }
  });
  test("refused endpoint is retryable upstream", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{}") });
    const port = server.port;
    await server.stop(true);
    await expect(invokeHttpRpc(`http://127.0.0.1:${port}/rpc`, "{}", { timeoutMs: 2_000 })).rejects.toThrow("unreachable");
  });
});

describe("https rpc tls env", () => {
  const startHttps = () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: TEST_SERVER_CERT, key: TEST_SERVER_KEY },
      fetch: () => new Response(JSON.stringify({ outcome: "OK", secure: true }), { headers: { "content-type": "application/json" } }),
    });
  test("CA env file enables verified https; missing CA fails with remedy", async () => {
    const dir = makeDir();
    const caFile = join(dir, "ca.pem");
    writeFileSync(caFile, TEST_CA_CERT);
    const server = startHttps();
    try {
      const endpoint = `https://127.0.0.1:${server.port}/rpc`;
      setTlsEnv("CAPCLI_RPC_CA", undefined);
      setTlsEnv("CAPCLI_RPC_CERT", undefined);
      setTlsEnv("CAPCLI_RPC_KEY", undefined);
      await expect(invokeHttpRpc(endpoint, "{}")).rejects.toThrow("CAPCLI_RPC_CA");
      setTlsEnv("CAPCLI_RPC_CA", caFile);
      expect(await invokeHttpRpc(endpoint, "{}")).toContain("secure");
      setTlsEnv("CAPCLI_RPC_CA", TEST_CA_CERT);
      expect(await invokeHttpRpc(endpoint, "{}")).toContain("secure");
    } finally {
      await server.stop(true);
      cleanupDirs(dir);
    }
  });
  test("mTLS pair env, unpaired cert, unreadable CA", async () => {
    const dir = makeDir();
    const caFile = join(dir, "ca.pem");
    const certFile = join(dir, "client.pem");
    const keyFile = join(dir, "client.key");
    writeFileSync(caFile, TEST_CA_CERT);
    writeFileSync(certFile, TEST_CLIENT_CERT);
    writeFileSync(keyFile, TEST_CLIENT_KEY);
    const server = startHttps();
    try {
      const endpoint = `https://127.0.0.1:${server.port}/rpc`;
      setTlsEnv("CAPCLI_RPC_CA", caFile);
      setTlsEnv("CAPCLI_RPC_CERT", certFile);
      setTlsEnv("CAPCLI_RPC_KEY", keyFile);
      expect(await invokeHttpRpc(endpoint, "{}")).toContain("secure");
      setTlsEnv("CAPCLI_RPC_KEY", undefined);
      await expect(invokeHttpRpc(endpoint, "{}")).rejects.toThrow("must be set together");
      setTlsEnv("CAPCLI_RPC_CERT", undefined);
      setTlsEnv("CAPCLI_RPC_CA", join(dir, "missing-ca.pem"));
      await expect(invokeHttpRpc(endpoint, "{}")).rejects.toThrow("CAPCLI_RPC_CA file");
    } finally {
      await server.stop(true);
      cleanupDirs(dir);
    }
  });
});

describe("unix rpc socket client branches", () => {
  const startUnix = (
    dir: string,
    onLine: (line: string, sock: { write: (b: Uint8Array) => number; end: () => void; terminate: () => void }) => void,
  ) => {
    const path = join(dir, "rpc.sock");
    let buf = "";
    const listener = listenSocket({
      unix: path,
      socket: {
        data: (sock, chunk) => {
          buf += new TextDecoder().decode(chunk);
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          const line = buf.slice(0, nl);
          buf = "";
          onLine(line, sock);
        },
      },
    });
    return { path, listener };
  };
  test("hanging server: wait-deadline and ambiguous timeouts", async () => {
    const dir = makeDir();
    const { path, listener } = startUnix(dir, () => undefined);
    try {
      await expect(invokeRpcUnixSocket(path, "{}", { timeoutMs: 150, waitDeadline: true })).rejects.toThrow("emit --wait exceeded");
      await expect(invokeRpcUnixSocket(path, "{}", { timeoutMs: 150 })).rejects.toThrow("outcome unknown");
    } finally {
      await listener.stop(true);
      cleanupDirs(dir);
    }
  });
  test("empty close is ambiguous; partial line without newline resolves on close", async () => {
    const dir = makeDir();
    const empty = startUnix(dir, (_line, sock) => sock.end());
    try {
      await expect(invokeRpcUnixSocket(empty.path, "{}", { timeoutMs: 2_000 })).rejects.toThrow("closed with empty response");
    } finally {
      await empty.listener.stop(true);
    }
    const partial = startUnix(dir, (_line, sock) => {
      sock.write(new TextEncoder().encode('{"outcome":"OK"}'));
      sock.end();
    });
    try {
      expect(await invokeRpcUnixSocket(partial.path, "{}", { timeoutMs: 2_000 })).toContain("OK");
    } finally {
      await partial.listener.stop(true);
      cleanupDirs(dir);
    }
  });
  test("missing socket is retryable; unix:// endpoint form works", async () => {
    const dir = makeDir();
    await expect(invokeRpcUnixSocket(join(dir, "nope.sock"), "{}", { timeoutMs: 2_000 })).rejects.toThrow("unreachable");
    const echo = startUnix(dir, (line, sock) => {
      sock.write(new TextEncoder().encode(`${JSON.stringify({ echo: line })}\n`));
    });
    try {
      expect(await invokeRpcUnixSocket(`unix://${echo.path}`, "hello", { timeoutMs: 2_000 })).toContain("hello");
    } finally {
      await echo.listener.stop(true);
      cleanupDirs(dir);
    }
  });
});
