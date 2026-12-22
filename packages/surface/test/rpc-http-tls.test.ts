import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRpcHttpServerAdapter } from "../src/rpc-http.adapter.js";
import { resolveTransportAuthTokenCore as resolveTransportAuthToken } from "../src/surface-policy.core.js";

const formatError = (msg: string, code?: string): string => JSON.stringify({ error: msg, code: code ?? null });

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

interface Certs {
  readonly dir: string;
  readonly ca: string;
  readonly serverCert: string;
  readonly serverKey: string;
  readonly clientCert: string;
  readonly clientKey: string;
}

const makeCerts = (): Certs => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-rpc-tls-"));
  const run = (args: readonly string[]): void => {
    execFileSync("openssl", [...args], { cwd: dir, stdio: "pipe" });
  };
  run([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=capcli-test-ca",
  ]);
  writeFileSync(join(dir, "server.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
  run(["req", "-newkey", "rsa:2048", "-keyout", "server.key", "-out", "server.csr", "-nodes", "-subj", "/CN=localhost"]);
  run([
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "server.crt",
    "-days",
    "1",
    "-extfile",
    "server.ext",
  ]);
  run(["req", "-newkey", "rsa:2048", "-keyout", "client.key", "-out", "client.csr", "-nodes", "-subj", "/CN=capcli-client"]);
  run(["x509", "-req", "-in", "client.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "client.crt", "-days", "1"]);
  const read = (name: string): string => readFileSync(join(dir, name), "utf8");
  return {
    dir,
    ca: read("ca.crt"),
    serverCert: read("server.crt"),
    serverKey: read("server.key"),
    clientCert: read("client.crt"),
    clientKey: read("client.key"),
  };
};

describe("rpc http bind policy", () => {
  test("non-loopback plaintext bind is refused, loopback and explicit allow-plaintext work", async () => {
    expect(() => startRpcHttpServerAdapter("http://0.0.0.0:0/rpc", async (line) => line, formatError)).toThrow(
      "refusing plaintext non-loopback rpc bind",
    );
    expect(() => startRpcHttpServerAdapter("https://127.0.0.1:0/rpc", async (line) => line, formatError)).toThrow(
      "https rpc bind requires TLS",
    );
    const loopback = await startRpcHttpServerAdapter("http://127.0.0.1:0/rpc", async (line) => line, formatError);
    try {
      const res = await postJson(loopback.endpoint, JSON.stringify({ kind: "control", verb: "status", permit_token: "tok" }));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("permit_token");
    } finally {
      await loopback.stop();
    }
    const allowed = await startRpcHttpServerAdapter("http://0.0.0.0:0/rpc", async (line) => line, formatError, {
      allowPlaintextNonLoopback: true,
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
    const server = await startRpcHttpServerAdapter("http://127.0.0.1:0/rpc", async (line) => line, formatError);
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
    const server = await startRpcHttpServerAdapter(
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
      rmSync(certs.dir, { recursive: true, force: true });
    }
  });
});

describe("rpc bearer binding and host hardening", () => {
  test("bearer must equal frame permit, strict grammar, malformed host is 403 typed", async () => {
    const seen: string[] = [];
    const server = await startRpcHttpServerAdapter(
      "http://0.0.0.0:0/rpc",
      async (line) => {
        seen.push(line);
        return line;
      },
      formatError,
      { allowPlaintextNonLoopback: true },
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
        `POST /rpc HTTP/1.0\r\nContent-Type: application/json\r\nAuthorization: Bearer permit-a\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absent).toBe(403);
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});

describe("rpc absolute-uri target", () => {
  test("absolute-uri target is rejected even with a valid Host header", async () => {
    const server = await startRpcHttpServerAdapter("http://127.0.0.1:0/rpc", async (line) => line, formatError);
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
      expect(normalized).toBe(403);
      const sameHost = await rawHttpStatus(
        port,
        `POST http://127.0.0.1:${port}/rpc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(sameHost).toBe(403);
      const absentHost = await rawHttpStatus(
        port,
        `POST /rpc HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(absentHost).toBe(403);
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
    expect(resolveTransportAuthToken(true, undefined, undefined, "root-token")).toBeUndefined();
    expect(resolveTransportAuthToken(true, "", undefined, "root-token")).toBeUndefined();
    expect(resolveTransportAuthToken(true, "Bearer agent-token", undefined, "root-token")).toBe("agent-token");
    expect(resolveTransportAuthToken(true, undefined, "arg-token", "root-token")).toBe("arg-token");
    expect(resolveTransportAuthToken(false, undefined, undefined, "local-token")).toBe("local-token");
  });
});
