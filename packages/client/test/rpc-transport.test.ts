import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagCode, decodeTransportResult } from "@capcli/protocol";
import { TRANSPORT_CAPABILITIES } from "@capcli/protocol";
import { serveMcpHttp } from "../src/mcp.wire.js";
import { deliverRemoteResult } from "../src/rpc-args.wire.js";
import { invokeRpcSocket } from "../src/rpc.wire.js";

const bunBin = (): string => {
  const candidates = [Bun.which("bun"), Bun.which("bun.exe"), process.execPath].filter(
    (candidate): candidate is string => candidate !== null && candidate.length > 0,
  );
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined)
    throw new Error(`no existing bun executable among ${candidates.join(", ") || "(none)"}; install bun or add it to PATH`);
  return found;
};

const frame = { kind: "snapshot", token: null, text: "ok", json: "{}" };
const error = { code: DiagCode.E_IO_UPSTREAM, retryable: false, trace_id: "t", message: "boom" };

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

describe("rpc transport response validation", () => {
  test("malformed and skewed success responses are rejected", () => {
    expect(() => decodeTransportResult("garbage")).toThrow("invalid RPC transport response");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0 }))).toThrow("invalid RPC transport response");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0, frame: { ...frame, json: "notjson" } }))).toThrow(
      "frame.json is not valid JSON",
    );
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "ERROR", exit_code: 0, error, frame }))).toThrow("inconsistent");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 1, frame }))).toThrow("inconsistent");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0, error, frame }))).toThrow("carries an error");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "ERROR", exit_code: 1, frame }))).toThrow("carries no error");
    expect(() => decodeTransportResult(JSON.stringify({ outcome: "CONFLICT", exit_code: 1, error, frame }))).toThrow("inconsistent");
    const ok = decodeTransportResult(JSON.stringify({ outcome: "OK", exit_code: 0, frame }));
    expect(ok.result.outcome).toBe("OK");
    const err = decodeTransportResult(JSON.stringify({ outcome: "ERROR", exit_code: 6, error }));
    expect(err.result.exit_code).toBe(6);
  });

  test("garbage emit response is ambiguous, garbage read is upstream", async () => {
    const emitInput = { command: "emit", args: {}, sync: { format: "json" as const }, traceId: "t" };
    await expect(deliverRemoteResult(emitInput, "garbage", tmpdir(), false, async () => undefined)).rejects.toThrow("outcome unknown");
    const statusInput = { command: "status", args: {}, sync: { format: "json" as const }, traceId: "t" };
    await expect(
      deliverRemoteResult(
        statusInput,
        JSON.stringify({ outcome: "OK", exit_code: 0, frame: { ...frame, json: "notjson" } }),
        tmpdir(),
        true,
        async () => undefined,
      ),
    ).rejects.toThrow("invalid RPC transport response");
  });

  test("http rpc sends Authorization Bearer permit and surfaces typed error body", async () => {
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        seen.push(req.headers.get("authorization"));
        const bodyText = await req.text();
        if (bodyText.includes('"permit_token":"bad"')) {
          return Response.json({ outcome: "ERROR", exit_code: 1, error: { ...error, code: DiagCode.E_PERMIT_INVALID } }, { status: 401 });
        }
        return Response.json({ state_modified: false, data: {} });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/rpc`;
      await invokeRpcSocket(url, JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: "permit-a" }));
      expect(seen[0]).toBe("Bearer permit-a");
      const typed = await invokeRpcSocket(url, JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: "bad" }));
      expect(typed).toContain(DiagCode.E_PERMIT_INVALID);
      await invokeRpcSocket(
        url,
        JSON.stringify({ kind: "transport", input: { command: "status", args: {}, sync: {}, auth_header: "permit-b" } }),
      );
      expect(seen[seen.length - 1]).toBe("Bearer permit-b");
    } finally {
      await server.stop(true);
    }
  });
});

describe("mcp http bind and auth policy", () => {
  const app = {
    name: "capcli",
    version: 1 as const,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: [],
    invoke: async () => ({
      outcome: "OK" as const,
      exit_code: 0 as const,
      frame: { kind: "snapshot" as const, token: null, text: "ok", json: "{}" },
    }),
  };
  const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });

  test("non-loopback plaintext bind is refused without opt-in", async () => {
    await expect(serveMcpHttp(app, { hostname: "0.0.0.0", port: 0, permit_token: "permit-a" })).rejects.toThrow(
      "refusing plaintext non-loopback mcp bind",
    );
    await expect(serveMcpHttp(app, { hostname: "0.0.0.0", port: 0, allow_plaintext_non_loopback: true })).rejects.toThrow(
      "requires a permit token",
    );
  });

  test("loopback rejects evil Host and Origin, accepts legit initialize", async () => {
    const handle = await serveMcpHttp(app, { hostname: "127.0.0.1", port: 0 });
    try {
      const ok = await fetch(handle.url, { method: "POST", headers: { "content-type": "application/json" }, body: initialize });
      expect(ok.status).toBe(200);
      const origin = await fetch(handle.url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: initialize,
      });
      expect(origin.status).toBe(403);
      const evilHost = await rawHttpStatus(
        handle.port,
        `POST /mcp HTTP/1.1\r\nHost: evil.example:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(evilHost).toBe(403);
      const malformedHost = await rawHttpStatus(
        handle.port,
        `POST /mcp HTTP/1.1\r\nHost: bad host!!\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(malformedHost).toBe(403);
      const absentHost = await rawHttpStatus(
        handle.port,
        `POST /mcp HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(absentHost).toBe(400);
      const absoluteUri = await rawHttpStatus(
        handle.port,
        `POST http://evil.example/mcp HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(absoluteUri).toBe(200);
      const absoluteUriEvilHost = await rawHttpStatus(
        handle.port,
        `POST http://evil.example/mcp HTTP/1.1\r\nHost: evil.example:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(absoluteUriEvilHost).toBe(403);
      const duplicateHost = await rawHttpStatus(
        handle.port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(duplicateHost).toBe(403);
      const doubleSlash = await rawHttpStatus(
        handle.port,
        `POST //evil.example/mcp HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`,
      );
      expect(doubleSlash).toBe(404);
      const oversizeDeclared = await rawHttpStatus(
        handle.port,
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\nContent-Type: application/json\r\nContent-Length: 16777217\r\nConnection: close\r\n\r\n`,
      );
      expect(oversizeDeclared).toBe(413);
    } finally {
      await handle.stop();
    }
  });

  test("non-loopback opt-in requires bearer equal to permit", async () => {
    const handle = await serveMcpHttp(app, {
      hostname: "0.0.0.0",
      port: 0,
      permit_token: "permit-a",
      allow_plaintext_non_loopback: true,
    });
    try {
      const url = `http://127.0.0.1:${handle.port}/mcp`;
      const post = (headers: Readonly<Record<string, string>>) =>
        fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: initialize });
      expect((await post({})).status).toBe(401);
      expect((await post({ authorization: "Bearer x" })).status).toBe(401);
      expect((await post({ authorization: "permit-a" })).status).toBe(401);
      expect((await post({ authorization: "Bearer  permit-a" })).status).toBe(401);
      const ok = await post({ authorization: "Bearer permit-a" });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("serverInfo");
    } finally {
      await handle.stop();
    }
  });

  test("loopback permit mismatch is rejected and tls bind requires bearer", async () => {
    const loopback = await serveMcpHttp(app, { hostname: "127.0.0.1", port: 0, permit_token: "permit-a" });
    try {
      const wrong = await fetch(loopback.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer x" },
        body: initialize,
      });
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("www-authenticate")).toBe("Bearer");
    } finally {
      await loopback.stop();
    }
    const cert = `-----BEGIN CERTIFICATE-----
MIIBsTCCAVagAwIBAgICEAEwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOY2FwY2xp
LXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAUMRIwEAYD
VQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQOZNS0tVmH
mxBjG9xqBHIJJZdBxYITaxJ06mw/L8cMZJTTF8Gft3fcgAnWFMwyCLS7hXZfETT+
A9wibzLGsl7ao4GSMIGPMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMBMG
A1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGHBH8AAAGCCWxvY2FsaG9zdDAd
BgNVHQ4EFgQUd/BZfYClVSdP4Uk4sexaRmWTshwwHwYDVR0jBBgwFoAUkNCc14L+
njCzeQoEo0l7dJ7mOOUwCgYIKoZIzj0EAwIDSQAwRgIhAJLH97f7iRuYis9VLa+e
Vnn8L2Y+XMqN9xV98GK8DdXAAiEAiVFbNEeDepyaN6RLGGN8l9SNbJNkQMmfo2Gx
VyaBFiU=
-----END CERTIFICATE-----
`;
    const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgV/Fc0fvnrAUXIQyd
LfqoK9iNJzvBIXOqOUCwfD7dzeChRANCAAQOZNS0tVmHmxBjG9xqBHIJJZdBxYIT
axJ06mw/L8cMZJTTF8Gft3fcgAnWFMwyCLS7hXZfETT+A9wibzLGsl7a
-----END PRIVATE KEY-----
`;
    const tlsHandle = await serveMcpHttp(app, { hostname: "127.0.0.1", port: 0, permit_token: "permit-a", tls: { cert, key } });
    try {
      expect(tlsHandle.url.startsWith("https://127.0.0.1:")).toBe(true);
      const post = (headers: Readonly<Record<string, string>>) =>
        fetch(tlsHandle.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: initialize,
          tls: { rejectUnauthorized: false },
        });
      expect((await post({})).status).toBe(401);
      expect((await post({ authorization: "Bearer x" })).status).toBe(401);
      const origin = await post({ authorization: "Bearer permit-a", origin: "https://evil.example" });
      expect(origin.status).toBe(403);
      const ok = await post({ authorization: "Bearer permit-a" });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("serverInfo");
    } finally {
      await tlsHandle.stop();
    }
  });
});

describe("capcli-remote down failure shape", () => {
  test("down without permit emits typed JSON on stdout, no stack trace", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json(
          {
            outcome: "ERROR",
            exit_code: 1,
            error: { code: DiagCode.E_PERMIT_INVALID, retryable: false, trace_id: "t", message: "missing permit token" },
          },
          { status: 401 },
        ),
    });
    try {
      const binPath = join(import.meta.dir, "..", "..", "cli", "src", "remote-bin.wire.ts");
      const proc = Bun.spawn([bunBin(), binPath, "down", "--rpc-addr", `http://127.0.0.1:${server.port}/rpc`, "--format", "json"], {
        cwd: tmpdir(),
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CAPCLI_ENDPOINT" && k !== "CAPCLI_PERMIT")),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit_code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exit_code).not.toBe(0);
      expect(JSON.parse(stdout.trim()).code).toBe(DiagCode.E_PERMIT_INVALID);
      expect(stderr).not.toContain("at ");
    } finally {
      await server.stop(true);
    }
  });
});
