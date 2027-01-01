import { describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { startRpcHttpServer } from "../src/rpc-http.wire.js";
import { resolveTransportAuthTokenCore } from "../src/surface-policy.core.js";

const formatError = (error: { readonly code: string; readonly message: string }): string =>
  JSON.stringify({ error: error.message, code: error.code });

const postJson = (url: string, body: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

const rawHttpStatus = (port: number, request: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => resolve(Number(/HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
    socket.on("error", reject);
  });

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

interface Certs {
  readonly ca: string;
  readonly serverCert: string;
  readonly serverKey: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

const makeCerts = (): Certs => ({
  ca: TEST_CA_CERT,
  serverCert: TEST_SERVER_CERT,
  serverKey: TEST_SERVER_KEY,
  clientCert: TEST_CLIENT_CERT,
  clientKey: TEST_CLIENT_KEY,
});

describe("rpc http bind policy", () => {
  test("non-loopback plaintext bind is refused, loopback and explicit allow-plaintext work", async () => {
    expect(() => startRpcHttpServer("http://0.0.0.0:0/rpc", async (line) => line, formatError)).toThrow(
      "refusing plaintext non-loopback rpc bind",
    );
    expect(() => startRpcHttpServer("https://127.0.0.1:0/rpc", async (line) => line, formatError)).toThrow("https rpc bind requires TLS");
    const loopback = await startRpcHttpServer("http://127.0.0.1:0/rpc", async (line) => line, formatError);
    try {
      const res = await postJson(loopback.endpoint, JSON.stringify({ kind: "control", verb: "status", permit_token: "tok" }));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("permit_token");
    } finally {
      await loopback.stop();
    }
    const allowed = await startRpcHttpServer("http://0.0.0.0:0/rpc", async (line) => line, formatError, {
      allow_plaintext_non_loopback: true,
    });
    try {
      const port = Number(new URL(allowed.endpoint).port);
      const noBearer = await postJson(`http://127.0.0.1:${port}/rpc`, "{}");
      expect(noBearer.status).toBe(401);
      const withBearer = await postJson(`http://127.0.0.1:${port}/rpc`, "{}", { authorization: "Bearer tok" });
      expect(withBearer.status).toBe(200);
    } finally {
      await allowed.stop();
    }
  });

  test("Origin and foreign Host headers are rejected on loopback", async () => {
    const server = await startRpcHttpServer("http://127.0.0.1:0/rpc", async (line) => line, formatError);
    try {
      const origin = await postJson(server.endpoint, "{}", { origin: "https://evil.example" });
      expect(origin.status).toBe(403);
      const port = Number(new URL(server.endpoint).port);
      const body = "{}";
      const status = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nHost: evil.example:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(status).toBe(403);
    } finally {
      await server.stop();
    }
  });
});

describe("rpc https with mTLS and bearer", () => {
  test("missing bearer is 401, mTLS without client cert fails handshake, with cert and bearer succeeds", async () => {
    const certs = makeCerts();
    const seen: string[] = [];
    const server = await startRpcHttpServer(
      "https://127.0.0.1:0/rpc",
      async (line) => {
        seen.push(line);
        return line;
      },
      formatError,
      { tls: { cert: certs.serverCert, key: certs.serverKey, ca: certs.ca } },
    );
    try {
      expect(server.endpoint.startsWith("https://")).toBe(true);
      let handshakeFailed = false;
      try {
        await fetch(server.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer tok" },
          body: "{}",
          tls: { ca: certs.ca },
        });
      } catch {
        handshakeFailed = true;
      }
      expect(handshakeFailed).toBe(true);
      const clientTls = { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey };
      const noBearer = await fetch(server.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "control", verb: "status" }),
        tls: clientTls,
      });
      expect(noBearer.status).toBe(401);
      const withBearer = await fetch(server.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer permit-123" },
        body: JSON.stringify({ kind: "control", verb: "status", payload: {} }),
        tls: clientTls,
      });
      expect(withBearer.status).toBe(200);
      expect(seen[seen.length - 1]).toContain('"permit_token":"permit-123"');
      const transport = await fetch(server.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer permit-456" },
        body: JSON.stringify({ kind: "transport", input: { command: "status", args: {}, sync: {} } }),
        tls: clientTls,
      });
      expect(transport.status).toBe(200);
      expect(seen[seen.length - 1]).toContain('"authHeader":"Bearer permit-456"');
    } finally {
      await server.stop();
    }
  });
});

describe("rpc bearer binding and host hardening", () => {
  test("bearer must equal frame permit, strict grammar, malformed host is 403 typed, absent host is 400 bare", async () => {
    const seen: string[] = [];
    const server = await startRpcHttpServer(
      "http://0.0.0.0:0/rpc",
      async (line) => {
        seen.push(line);
        return line;
      },
      formatError,
      { allow_plaintext_non_loopback: true },
    );
    try {
      const port = Number(new URL(server.endpoint).port);
      const url = `http://127.0.0.1:${port}/rpc`;
      const mismatch = await postJson(
        url,
        JSON.stringify({ kind: "transport", input: { command: "status", args: {}, sync: {}, authHeader: "permit-a" } }),
        { authorization: "Bearer permit-b" },
      );
      expect(mismatch.status).toBe(401);
      expect(await mismatch.text()).toContain("does not match frame permit");
      const controlMismatch = await postJson(
        url,
        JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: "permit-a" }),
        {
          authorization: "Bearer permit-b",
        },
      );
      expect(controlMismatch.status).toBe(401);
      const match = await postJson(
        url,
        JSON.stringify({ kind: "transport", input: { command: "status", args: {}, sync: {}, authHeader: "Bearer permit-a" } }),
        { authorization: "Bearer permit-a" },
      );
      expect(match.status).toBe(200);
      const argPermit = await postJson(
        url,
        JSON.stringify({ kind: "transport", input: { command: "status", args: { permit: "permit-a" }, sync: {} } }),
        { authorization: "Bearer permit-b" },
      );
      expect(argPermit.status).toBe(401);
      for (const bad of ["permit-a", "Bearer  permit-a", "Bearer permit-a extra", "Basic permit-a"]) {
        const res = await postJson(url, "{}", { authorization: bad });
        expect(res.status).toBe(401);
      }
      const body = "{}";
      const malformed = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nHost: bad host!!\r\nContent-Type: application/json\r\nAuthorization: Bearer permit-a\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(malformed).toBe(403);
      const absent = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nAuthorization: Bearer permit-a\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absent).toBe(400);
      const absentHttp10 = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.0\r\nContent-Type: application/json\r\nAuthorization: Bearer permit-a\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absentHttp10).toBe(403);
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});

describe("rpc absolute-uri target", () => {
  test("absolute-uri target is origin-form under Bun.serve; Host and Origin policy still decide", async () => {
    const server = await startRpcHttpServer("http://127.0.0.1:0/rpc", async (line) => line, formatError);
    try {
      const port = Number(new URL(server.endpoint).port);
      const body = "{}";
      const evilHost = await rawHttpStatus(
        port,
        `POST http://127.0.0.1:${port}/rpc HTTP/1.1\r\nHost: evil.example:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(evilHost).toBe(403);
      const normalized = await rawHttpStatus(
        port,
        `POST http://evil.example/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(normalized).toBe(200);
      const sameHost = await rawHttpStatus(
        port,
        `POST http://127.0.0.1:${port}/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(sameHost).toBe(200);
      const absoluteOrigin = await rawHttpStatus(
        port,
        `POST http://127.0.0.1:${port}/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absoluteOrigin).toBe(403);
      const absentHost = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absentHost).toBe(400);
      const duplicateHost = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(duplicateHost).toBe(403);
      const chunked = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
      );
      expect(chunked).toBe(200);
      const smuggled = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{}`,
      );
      expect(smuggled).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe("daemon ambient permit", () => {
  test("remote mode never falls back to daemon permit token", () => {
    expect(resolveTransportAuthTokenCore(true, undefined, undefined, "root-token")).toBeUndefined();
    expect(resolveTransportAuthTokenCore(true, "", undefined, "root-token")).toBeUndefined();
    expect(resolveTransportAuthTokenCore(true, "Bearer agent-token", undefined, "root-token")).toBe("agent-token");
    expect(resolveTransportAuthTokenCore(true, undefined, "arg-token", "root-token")).toBe("arg-token");
    expect(resolveTransportAuthTokenCore(false, undefined, undefined, "local-token")).toBe("local-token");
  });
});
