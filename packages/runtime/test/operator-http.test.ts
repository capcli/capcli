import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorHttpError, operatorHttpRequest } from "../src/index.js";

const capture = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected rejection");
};

const asError = (err: unknown): Error => {
  if (!(err instanceof Error)) throw new Error(`expected Error, got ${String(err)}`);
  return err;
};

const asOperatorError = (err: unknown): OperatorHttpError => {
  if (!(err instanceof OperatorHttpError)) throw new Error(`expected OperatorHttpError, got ${String(err)}`);
  return err;
};

describe("operatorHttpRequest loopback roundtrip", () => {
  test("method, headers and string body round-trip; status, ok, headers and body returned", async () => {
    const seen: { method: string; auth: string | null; contentType: string | null; body: string }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push({
          method: req.method,
          auth: req.headers.get("authorization"),
          contentType: req.headers.get("content-type"),
          body: await req.text(),
        });
        return new Response('{"outcome":"OK"}', { status: 201, headers: { "x-reply": "yes" } });
      },
    });
    try {
      const res = await operatorHttpRequest({
        url: `http://127.0.0.1:${server.port}/rpc`,
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer permit-1" },
        body: '{"kind":"control"}',
        maxBytes: 1024,
      });
      expect(seen).toEqual([{ method: "POST", auth: "Bearer permit-1", contentType: "application/json", body: '{"kind":"control"}' }]);
      expect(res.status).toBe(201);
      expect(res.ok).toBe(true);
      expect(res.headers["x-reply"]).toBe("yes");
      expect(new TextDecoder().decode(res.body)).toBe('{"outcome":"OK"}');
    } finally {
      await server.stop(true);
    }
  });

  test("byte body round-trips verbatim; non-2xx is returned, not thrown", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        return new Response(await req.arrayBuffer(), { status: 503 });
      },
    });
    try {
      const res = await operatorHttpRequest({
        url: `http://127.0.0.1:${server.port}/rpc`,
        method: "POST",
        body: new Uint8Array([0, 1, 2, 255]),
        maxBytes: 1024,
      });
      expect(res.status).toBe(503);
      expect(res.ok).toBe(false);
      expect([...res.body]).toEqual([0, 1, 2, 255]);
    } finally {
      await server.stop(true);
    }
  });

  test("redirects error by default with no follow or re-send; follow is opt-in", async () => {
    let hits = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        hits++;
        if (new URL(req.url).pathname === "/redir") return new Response(null, { status: 302, headers: { location: "/target" } });
        return new Response("target-body");
      },
    });
    try {
      const err = asOperatorError(
        await capture(operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/redir`, method: "POST", body: "{}", maxBytes: 1024 })),
      );
      expect(err.phase).toBe("request");
      expect(err.code).toBe("UnexpectedRedirect");
      expect(hits).toBe(1);
      const followed = await operatorHttpRequest({
        url: `http://127.0.0.1:${server.port}/redir`,
        method: "GET",
        redirect: "follow",
        maxBytes: 1024,
      });
      expect(followed.status).toBe(200);
      expect(new TextDecoder().decode(followed.body)).toBe("target-body");
    } finally {
      await server.stop(true);
    }
  });
});

describe("operatorHttpRequest timeout, abort and connect errors", () => {
  test("timeoutMs aborts a slow response as request-phase TimeoutError", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(400);
        return new Response("slow");
      },
    });
    try {
      const err = asOperatorError(
        await capture(
          operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/rpc`, method: "POST", body: "{}", timeoutMs: 50, maxBytes: 1024 }),
        ),
      );
      expect(err.phase).toBe("request");
      expect(err.name).toBe("TimeoutError");
      expect(err.cause.name).toBe("TimeoutError");
    } finally {
      await server.stop(true);
    }
  });

  test("caller signal composes with timeoutMs and aborts in flight", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(400);
        return new Response("slow");
      },
    });
    try {
      const controller = new AbortController();
      const pending = operatorHttpRequest({
        url: `http://127.0.0.1:${server.port}/rpc`,
        method: "POST",
        body: "{}",
        signal: controller.signal,
        timeoutMs: 5_000,
        maxBytes: 1024,
      });
      setTimeout(() => controller.abort(), 30);
      const err = asOperatorError(await capture(pending));
      expect(err.phase).toBe("request");
      expect(err.name).toBe("AbortError");
    } finally {
      await server.stop(true);
    }
  });

  test("connect refused is request-phase with the connect code preserved, single attempt", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
    const deadPort = probe.port;
    await probe.stop(true);
    const err = asOperatorError(
      await capture(operatorHttpRequest({ url: `http://127.0.0.1:${deadPort}/rpc`, method: "POST", body: "{}", maxBytes: 1024 })),
    );
    expect(err.phase).toBe("request");
    expect(err.code).toBe("ECONNREFUSED");
  });

  test("timeout while the body streams is body-phase, not request-phase", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("data", () => {
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"partial":');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no server address");
      const err = asOperatorError(
        await capture(
          operatorHttpRequest({
            url: `http://127.0.0.1:${address.port}/rpc`,
            method: "POST",
            body: "{}",
            timeoutMs: 2_000,
            maxBytes: 1024,
          }),
        ),
      );
      expect(err.phase).toBe("body");
      expect(err.name).toBe("TimeoutError");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("operatorHttpRequest body cap", () => {
  test("declared content-length over maxBytes throws the domain overflow", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x".repeat(100)) });
    try {
      const err = await capture(
        operatorHttpRequest({
          url: `http://127.0.0.1:${server.port}/rpc`,
          method: "POST",
          body: "{}",
          maxBytes: 10,
          overflowMessage: "rpc response exceeds cap",
        }),
      );
      expect(asError(err).name).toBe("CapcliDomainError");
      expect(asError(err).message).toContain("rpc response exceeds cap");
    } finally {
      await server.stop(true);
    }
  });

  test("streamed body over maxBytes without a declared length throws the domain overflow", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(64).fill(120));
              controller.close();
            },
          }),
        ),
    });
    try {
      const err = await capture(
        operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/rpc`, method: "POST", body: "{}", maxBytes: 10 }),
      );
      expect(asError(err).name).toBe("CapcliDomainError");
      expect(asError(err).message).toContain("exceeded 10 bytes");
    } finally {
      await server.stop(true);
    }
  });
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
  const dir = mkdtempSync(join(tmpdir(), "capcli-operator-tls-"));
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

describe("operatorHttpRequest TLS material", () => {
  test("verification is on by default; ca and client cert/key pass through; rejectUnauthorized opts out", async () => {
    const certs = makeCerts();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: certs.serverCert, key: certs.serverKey },
      fetch: () => new Response("tls-ok"),
    });
    try {
      const url = `https://127.0.0.1:${server.port}/rpc`;
      const unverified = asOperatorError(await capture(operatorHttpRequest({ url, method: "POST", body: "{}", maxBytes: 1024 })));
      expect(unverified.phase).toBe("request");
      expect(unverified.code).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");

      const withCa = await operatorHttpRequest({ url, method: "POST", body: "{}", maxBytes: 1024, tls: { ca: certs.ca } });
      expect(withCa.status).toBe(200);
      expect(new TextDecoder().decode(withCa.body)).toBe("tls-ok");

      const mtls = await operatorHttpRequest({
        url,
        method: "POST",
        body: "{}",
        maxBytes: 1024,
        tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
      });
      expect(mtls.status).toBe(200);

      const optedOut = await operatorHttpRequest({ url, method: "POST", body: "{}", maxBytes: 1024, tls: { rejectUnauthorized: false } });
      expect(optedOut.status).toBe(200);
    } finally {
      await server.stop(true);
      rmSync(certs.dir, { recursive: true, force: true });
    }
  });
});
