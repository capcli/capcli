import { describe, expect, test } from "bun:test";
import { type Socket, createServer } from "node:net";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { OperatorHttpError, operatorHttpRequest, pinnedHttpRequest, startPolicyHttpServer } from "../src/index.js";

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
        max_bytes: 1024,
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
        max_bytes: 1024,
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
        await capture(operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/redir`, method: "POST", body: "{}", max_bytes: 1024 })),
      );
      expect(err.phase).toBe("request");
      expect(err.code).toBe("UnexpectedRedirect");
      expect(hits).toBe(1);
      const followed = await operatorHttpRequest({
        url: `http://127.0.0.1:${server.port}/redir`,
        method: "GET",
        redirect: "follow",
        max_bytes: 1024,
      });
      expect(followed.status).toBe(200);
      expect(new TextDecoder().decode(followed.body)).toBe("target-body");
    } finally {
      await server.stop(true);
    }
  });
});

describe("operatorHttpRequest timeout, abort and connect errors", () => {
  test("timeout_ms aborts a slow response as request-phase TimeoutError", async () => {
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
          operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/rpc`, method: "POST", body: "{}", timeout_ms: 50, max_bytes: 1024 }),
        ),
      );
      expect(err.phase).toBe("request");
      expect(err.name).toBe("TimeoutError");
      expect(err.cause.name).toBe("TimeoutError");
    } finally {
      await server.stop(true);
    }
  });

  test("caller signal composes with timeout_ms and aborts in flight", async () => {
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
        timeout_ms: 5_000,
        max_bytes: 1024,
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
      await capture(operatorHttpRequest({ url: `http://127.0.0.1:${deadPort}/rpc`, method: "POST", body: "{}", max_bytes: 1024 })),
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
            timeout_ms: 2_000,
            max_bytes: 1024,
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
  test("declared content-length over max_bytes throws the domain overflow", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x".repeat(100)) });
    try {
      const err = await capture(
        operatorHttpRequest({
          url: `http://127.0.0.1:${server.port}/rpc`,
          method: "POST",
          body: "{}",
          max_bytes: 10,
          overflow_message: "rpc response exceeds cap",
        }),
      );
      expect(asError(err).name).toBe("CapcliDomainError");
      expect(asError(err).message).toContain("rpc response exceeds cap");
    } finally {
      await server.stop(true);
    }
  });

  test("streamed body over max_bytes without a declared length throws the domain overflow", async () => {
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
        operatorHttpRequest({ url: `http://127.0.0.1:${server.port}/rpc`, method: "POST", body: "{}", max_bytes: 10 }),
      );
      expect(asError(err).name).toBe("CapcliDomainError");
      expect(asError(err).message).toContain("exceeded 10 bytes");
    } finally {
      await server.stop(true);
    }
  });
});

const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIC8DCCAdigAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwGTEXMBUGA1UEAwwOY2Fw
Y2xpLXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAZMRcw
FQYDVQQDDA5jYXBjbGktdGVzdC1jYTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCC
AQoCggEBAJeOLQgyqlYmCD/lKDuDE1BQwQG3glYdHy+Bvr50iYbsDlgfLiFJOQDP
BaF7fhYnPECPUi/JaAOYhs+skWz4p7881/FE4cBWH3C8dN231HgXemR+64xWxA8i
smFFYjH87oeQVllif4n39Nzs6Ffn5+X2yT5oKd0bbV0rEP3KmCzN/udS0mTwSxIC
KIy7HrjPKDEj53cLIRqZP+ei8n2bnhQ8TJDB58JUhWvgtHDpKUylX3Klu+v9rwlV
UBhqQ6qlWJug6BDMIgb7EhOM4l77ijuDegOm6gSfxgZY9hBZpvy0I49epICmHlC7
TBHEAE2EPdpQpce3qsZGCrBjbvIgpL0CAwEAAaNCMEAwDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFBE9vx7WAZ5TAEvFqXyo3l5OIhE+
MA0GCSqGSIb3DQEBCwUAA4IBAQAN57pfVO8uD6e+DBrfDyzru2gZq5kLstu7Izhf
5S82/6FrdpLoY6YsjLZzmprEq3S7sR6wYOLsZ/7LNFqkT6DzoVggmvbCz1aW3Irv
vXj9evKplMFOHOlfRYbv5dZ1HQo6fbRRqrlCiuLgAxFHbL2aAIjSUMLMrWs8K0jV
m3mhdQCe1g8nYMOcNipj+7bf1KlI+i8pGISFidgj9oJnrE7mjOgGze1AwpQlPCuP
eAenR3M6fwJ3GKA2b7e6kcFm5HMTeYLeQUJwMDI76RS26DH3M4EWHpqvrZiaqlA4
de9rmoIS8QaPOVhV1HAk0Z13KT1jnox0aPke6ZzNcisx6gfs
-----END CERTIFICATE-----`;
const TEST_SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDEjCCAfqgAwIBAgICEAEwDQYJKoZIhvcNAQELBQAwGTEXMBUGA1UEAwwOY2Fw
Y2xpLXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAUMRIw
EAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIB
AQDMafhRa87jmZQQj8dwGMrDyiaJ73KP4bU5Ll2s9ekE7k6Sl00ZJeqzzdEMXUrj
DiWR9p1sETL+jxk54wyqBsgpFNVb8cl2SRv6ucEjST22nKpS/5JNWy6D75ppU7CQ
ZE6f/utEi7ampo32ziTNvOulkqCLWVxp/cSPt0OVC8byIr4uuCbKTu2w9grozB2Q
10sQLJc8KLMSu1uGJ3RxK5s3o2lBpdFgIoCRGP725fsDqXHSrjZnKCdFUKDF8JbX
A/QM7YKOJqRJkEnlMAT4jvdYvpyueOhhP91tXdl/q0vm4a1omYdVYvw24WMsgpGu
yRGnuGTAPcfFM5T0FlTLku5PAgMBAAGjaTBnMBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDAJBgNVHRMEAjAAMB0GA1UdDgQWBBTyuRvcKgwghrFfMJXd48JCdfEV
bjAfBgNVHSMEGDAWgBQRPb8e1gGeUwBLxal8qN5eTiIRPjANBgkqhkiG9w0BAQsF
AAOCAQEARdTASgXidkp+Kw0EQ5ZdMVuDsrDivoxo3YNTbr8iDQKcVdYXC8WacDQZ
+XrdoAdAi80u8LNSA88cBZuf1wzYECBtoQa/iZUnlN5Ug/rBNQ1hMyQGX6M0PrFi
GrQvzz0w0rY7haDZsPWeapxjKwzx/a6m1SHbKX7lMi9aguWyCRKLFcQLBoJfmnw4
/0iSrXvs29esYN5W1Y/+hDJRkK9MqIwwykvp9I4RjFwNbVtTbr8ttCrX9U3sAXXC
Ri4UfvTCm32pi3hgeJ1BPjB5RzQa6JUFAG6IChMkdVb5cK5i7UgTkZ48DR2ynouw
D+GLlT4HQbQIz3VUpIF9Bb3ElYbFpg==
-----END CERTIFICATE-----`;
const TEST_SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDMafhRa87jmZQQ
j8dwGMrDyiaJ73KP4bU5Ll2s9ekE7k6Sl00ZJeqzzdEMXUrjDiWR9p1sETL+jxk5
4wyqBsgpFNVb8cl2SRv6ucEjST22nKpS/5JNWy6D75ppU7CQZE6f/utEi7ampo32
ziTNvOulkqCLWVxp/cSPt0OVC8byIr4uuCbKTu2w9grozB2Q10sQLJc8KLMSu1uG
J3RxK5s3o2lBpdFgIoCRGP725fsDqXHSrjZnKCdFUKDF8JbXA/QM7YKOJqRJkEnl
MAT4jvdYvpyueOhhP91tXdl/q0vm4a1omYdVYvw24WMsgpGuyRGnuGTAPcfFM5T0
FlTLku5PAgMBAAECggEALi5KsWpfxT+vGcbB0etn86+54TO9eBAP9ykodKjhygFk
su2Ht4S/b3uyHM7+2ikaB83lZsLD+Iqvsko/VDJQCifww+LuFtERhyVsIuKrFJR0
Tmf6z4soCRqake0cWKKwuKjI0iWWUDQUoouT+P8TZcaoipLXtAJm4+kNVaDhg1Y6
YXDyszXsaY3RA0Ha5eyq7RYhbjeg3t1NARYQnycJEwktURnTfNtwT4/HTK9Bu6o1
K188l3W80Ux67pYW+TDFW1ehJQzEaYVa2jrgHaprDaA32471qVtUvcgmWOE8x+51
gW8g9Crn2e5D4HVtPeqJmbeDok1wLwFGNTWwX+qFgQKBgQD3HpyxTZatzmFb2ezd
kpOjfZcCkGGCeksj6IC3GGeOELY3fUoiV7Jk4oTQur0zCGDD3D7HVK9D8dGWx3+s
/yXXlW2rgVT1aY+WfELqTOGDRU/UOjyIztbbvC7OeJtzsHOKMIL3ld1EhOmFHW96
t/0no6FNx0b4u2TCLkEkONgdLwKBgQDTwnxIN+2dKG36dbMfWlwfd7tDvxcfDfmJ
+uWLAs3v/9ic5JFF//v3Y76zJ5vbrTO1k9+mAjayK1Nk9Pufrir5b0lm2+Oa6sLm
HLceMEAQCJZIcMxYgxLmN0WWXpeu1YOWVvUmZK582/JxDGOq6T6pLEnC8eQgd8iT
7nd7yvE44QKBgDmwEL4nMayjSAEML4pOBF8fG1iC4fB2ogHg7eNQNCRq7E6p1duM
g12fr4eWgEJgi05NpO4da8i9s8KyEbEN4wSfonlt+KpNmTJ1EZ3mkqJ1VLxjV+xL
9MZY+MhESW3JXD9/MaOgfYXYTTdA9tw8BUHypd4lTgEUpeHasGRHTNQLAoGBAKHN
jWExOuJGriIeJQvj41g4CGKvdF9KMk3348TgE7M6bq0TCN3Pxxs0n9YMgc7M/SHV
J6KVNm3VJReTCWDtl/CX1CJACh2pG9rwPgtXGtwlc49OgRVwsdQuj4FiLcxtYOpS
72ayr5DADvPKX62MI1DogkPuyDz2ydAe+jUg0EiBAoGBAKzrbe/k3JDu/7v5c7zi
T8P5W0uU498VH6uc5KluqxzRJ7jk7SfTFvWYZFP1ZWOcL5DUPp3o+I9HVtJ8ST/A
0VB+PokuH/VTqXkZJ2o2Xu6+AC4xx3eZj+H5xWkpGVwiHUMkDi/2bxJTGrQGF9C4
G13jGRtXgGIvcHLFyrsM1L7X
-----END PRIVATE KEY-----`;
const TEST_CLIENT_CERT = `-----BEGIN CERTIFICATE-----
MIIDDzCCAfegAwIBAgICEAIwDQYJKoZIhvcNAQELBQAwGTEXMBUGA1UEAwwOY2Fw
Y2xpLXRlc3QtY2EwHhcNMjAwMTAxMDAwMDAwWhcNNDkxMjMxMjM1OTU5WjAYMRYw
FAYDVQQDDA1jYXBjbGktY2xpZW50MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIB
CgKCAQEAm6XfhnSKOxSJOK+XCUNLfAa+njxokJRYocRAASh8shi/rIIYICx5EYwI
kTwjMg6K8X8vqrTdmlkvLWM87YaNqR0/1FRdVGPkTfrxRtR4qdxrWNH3z9nGk9M+
Lkc/WtktUWRWpf9rudDy8RKtNqpBFMzSCnh4Ab8BGD6aNSrhKGD22ZH1lx9COlxm
ilRSEeswC6tXJ+BnDszJJ5/LVlXr+Rok/eo5g1smgcR/dQOXpxjEqFOMLxFR24y3
Sk8uAvaGqWDFzmDAWpikNAvoXmq0M8gWFsCv7g+qJhuWo/KRgbYtzCu/QRmdsImJ
OoSxPY29eJ2AlmHinRKjFXKwJKfudwIDAQABo2IwYDAJBgNVHRMEAjAAMBMGA1Ud
JQQMMAoGCCsGAQUFBwMCMB0GA1UdDgQWBBQmeh2EhkW1pjMDWrjcMvwIgyhFkzAf
BgNVHSMEGDAWgBQRPb8e1gGeUwBLxal8qN5eTiIRPjANBgkqhkiG9w0BAQsFAAOC
AQEAKUESTdsrYsTKEbkR2o8jccuMEZjj8IJRdHd3Css6WAMvGXz+uOvuh5cO1FCb
s/DjIr/qk2PNPKxR3mxMNV0Rr9Fxz4fVsi4u6Avidlj3H+4zRrOmmoUlgU+jmBKe
8USYeczrsvroBQHJu4OSrrNcenCuuIuDjJBmsmLupfcbK7iP8N4CkMhrMO7LQO9G
s81O4abR9TIP5ZUJYpE8A60ALbn/oBqbezkZZgIx7psyY0XSRvvDS2A3luq0efge
EnZwYXhi3R4tnY9QLF/xxEiSlRB693UBghE4/Gi69S435720hDZO/ayRMbv0pZgL
Fkqwq9Mb+SELQNmfXmT8NLNnrg==
-----END CERTIFICATE-----`;
const TEST_CLIENT_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCbpd+GdIo7FIk4
r5cJQ0t8Br6ePGiQlFihxEABKHyyGL+sghggLHkRjAiRPCMyDorxfy+qtN2aWS8t
Yzztho2pHT/UVF1UY+RN+vFG1Hip3GtY0ffP2caT0z4uRz9a2S1RZFal/2u50PLx
Eq02qkEUzNIKeHgBvwEYPpo1KuEoYPbZkfWXH0I6XGaKVFIR6zALq1cn4GcOzMkn
n8tWVev5GiT96jmDWyaBxH91A5enGMSoU4wvEVHbjLdKTy4C9oapYMXOYMBamKQ0
C+hearQzyBYWwK/uD6omG5aj8pGBti3MK79BGZ2wiYk6hLE9jb14nYCWYeKdEqMV
crAkp+53AgMBAAECggEAM8FUMkFONZb+ifrZHhtiXjtf5v3vRyQM1L2NCtWLoSzZ
j2My4n/nQg5uStzUVzC+ws6n6vt5NHmzVkRJXjH/qNww/UmQPx94KvXmhMbh2JmS
mFY5MMQZY846PukyB+NvTkEvDsN/7qmsHr03G5ZBTclNjm3AedQpaQZoAIXhmKsg
pHd3srd3qau6NaVeWCkM7ZZ5N5AWrZ1NNCnMSSLFBQt+UdnS87lAXqywntpEOiK/
q88agptfcbm3JLWw6sGZh+mcX3ZhZHWK6cL1SQ5cm4pxfFAf6B4NNIn1ntdOnsr4
PNn+2UgEKCRxSQIubRQQNvHtoq074LfCP1vBQU0dAQKBgQDLIA2bW89FlUPbpdHN
ad3/hPShL0P7bmJPHpD3DcUgRJ0j9RqxUMhThE+dWD2deva086hHTCCeM+YNz5bZ
on0pNiuGuulAyvV8DDssB1HR8QXx+L0F1RA5gGQxSKoEqHMHAdpN5kt32EITAkuX
F4ZtFgrJWGYm6Kp+Oyv2w53IiwKBgQDEKgJUeSklOwwXeEAfMAwAhMtObcm9Ok64
O4lfhsqFUQ1RItder/yY0VIef+NDPJdronOPHDLW1lhd8DtFVbsZrE+ConidsfPM
cJSZnVnZ388lKmaTQf8whd3/AOlI7IJpPGIIn4R/f9ZjRAYT9GDQcZWrWLvYHE4r
uTgOXv3DRQKBgQCcwU++5Us/18FWcNFIRLsdxe1DtsYv8y/K/zvAbNAD5u+eIDlJ
PZ5bVXBbbQ2fypU5cBAddZJ2hHa1kc5Ihi0w8K0GfJgleHuaD5ZalAuAiRCde+fj
6FltBrhLkFgk4Bpk/fkKxP7YrfvPz6WmJHGJHcmVOLMcs9FfOSrkdHH/oQKBgFxn
CXfvJtGR0e1QSKwoPs8TvozwLGKFj8U6zkgAP2+zMVmx1s+UiKEXoN4bEdt/NDiQ
amzUNKJ8j12YpuLPMnYyc7WugLCPva7krSr7MvLteS8hnPXq1aFuvZa8QCeIuRmH
RwqW0ZwZhMx3o4FM0Tn+9yiigMGY+72e3ufuGQ0dAoGBAJfJSYWCJAn8YeIS4Y9n
m3zgpxj9epfReHA+lIMIC0j4Hp3k686GTn5UB+MBBBXWBzXWjWmpVWMMqQrnqljs
MdJNySM+otGdvaoR5yDUZYGrwIcP7MBab0wOXOssxZp1hWA9bYvj7J2/iWNtSb9H
qdQHvgXeXlVUMLKQO8GZa7oV
-----END PRIVATE KEY-----`;

describe("operatorHttpRequest TLS material", () => {
  test("verification is on by default; ca and client cert/key pass through; reject_unauthorized opts out", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: TEST_SERVER_CERT, key: TEST_SERVER_KEY },
      fetch: () => new Response("tls-ok"),
    });
    try {
      const url = `https://127.0.0.1:${server.port}/rpc`;
      const unverified = asOperatorError(await capture(operatorHttpRequest({ url, method: "POST", body: "{}", max_bytes: 1024 })));
      expect(unverified.phase).toBe("request");
      expect(unverified.code).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");

      const withCa = await operatorHttpRequest({ url, method: "POST", body: "{}", max_bytes: 1024, tls: { ca: TEST_CA } });
      expect(withCa.status).toBe(200);
      expect(new TextDecoder().decode(withCa.body)).toBe("tls-ok");

      const mtls = await operatorHttpRequest({
        url,
        method: "POST",
        body: "{}",
        max_bytes: 1024,
        tls: { ca: TEST_CA, cert: TEST_CLIENT_CERT, key: TEST_CLIENT_KEY },
      });
      expect(mtls.status).toBe(200);

      const optedOut = await operatorHttpRequest({ url, method: "POST", body: "{}", max_bytes: 1024, tls: { reject_unauthorized: false } });
      expect(optedOut.status).toBe(200);
    } finally {
      await server.stop(true);
    }
  });
});

describe("policy http server TLS and mTLS shape", () => {
  test("ca with request_cert_when_ca requires a client certificate; bearer still enforced", async () => {
    const server = startPolicyHttpServer(
      {
        hostname: "127.0.0.1",
        port: 0,
        https: true,
        tls: { cert: TEST_SERVER_CERT, key: TEST_SERVER_KEY, ca: TEST_CA },
        request_cert_when_ca: true,
        permit_token: "permit-token-value",
      },
      async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: "mtls-ok" }),
      (status, message) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: message }) }),
    );
    try {
      const url = `https://127.0.0.1:${server.port}/rpc`;
      let handshakeFailed = false;
      try {
        await fetch(url, {
          method: "POST",
          headers: { authorization: "Bearer permit-token-value" },
          body: "{}",
          tls: { ca: TEST_CA },
        });
      } catch {
        handshakeFailed = true;
      }
      expect(handshakeFailed).toBe(true);
      const noBearer = await fetch(url, {
        method: "POST",
        body: "{}",
        tls: { ca: TEST_CA, cert: TEST_CLIENT_CERT, key: TEST_CLIENT_KEY },
      });
      expect(noBearer.status).toBe(401);
      await noBearer.text();
      const ok = await fetch(url, {
        method: "POST",
        headers: { authorization: "Bearer permit-token-value" },
        body: "{}",
        tls: { ca: TEST_CA, cert: TEST_CLIENT_CERT, key: TEST_CLIENT_KEY },
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("mtls-ok");
    } finally {
      await server.stop();
    }
  });

  test("tls without ca does not request a client certificate", async () => {
    const server = startPolicyHttpServer(
      {
        hostname: "127.0.0.1",
        port: 0,
        https: true,
        tls: { cert: TEST_SERVER_CERT, key: TEST_SERVER_KEY },
        permit_token: "permit-token-value",
      },
      async () => ({ status: 200, headers: {}, body: "tls-ok" }),
      (status, message) => ({ status, body: message }),
    );
    try {
      const ok = await fetch(`https://127.0.0.1:${server.port}/rpc`, {
        method: "POST",
        headers: { authorization: "Bearer permit-token-value" },
        body: "{}",
        tls: { ca: TEST_CA },
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("tls-ok");
    } finally {
      await server.stop();
    }
  });
});

describe("pinnedHttpRequest egress redirect downgrade", () => {
  test("https to http redirect is refused before the http target is hit", async () => {
    let httpHits = 0;
    const httpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        httpHits += 1;
        return new Response("downgraded");
      },
    });
    const httpsServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: TEST_SERVER_CERT, key: TEST_SERVER_KEY },
      fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${httpServer.port}/` } }),
    });
    try {
      const err = await capture(
        pinnedHttpRequest(
          {
            url: `https://127.0.0.1:${httpsServer.port}/start`,
            method: "GET",
            headers: {},
            https_only: false,
            max_bytes: 1024,
            timeout_ms: 5_000,
            redirect: "follow",
            tls: { reject_unauthorized: false },
          },
          { allow_loopback: true },
        ),
      );
      expect(err instanceof CapcliDomainError ? err.diagnostic.code : "RAW").toBe(DiagCode.E_IO_SSRF);
      expect(httpHits).toBe(0);
    } finally {
      await httpsServer.stop(true);
      await httpServer.stop(true);
    }
  });
});
