import { describe, expect, test } from "bun:test";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { syncOpenApiResource } from "../src/openapi.wire.js";

const codeOf = <T>(fn: () => T): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};
const specWithServer = (serverUrl: string): string =>
  JSON.stringify({
    openapi: "3.0.0",
    info: { title: "probe", version: "1" },
    servers: [{ url: serverUrl }],
    paths: {
      "/echo": {
        post: {
          operationId: "echo",
          requestBody: {
            content: {
              "application/json": {
                schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
              },
            },
          },
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } },
            },
          },
        },
      },
    },
  });

describe("openapi local spec loading", () => {
  test("local file forms load without SSRF screening of the path", () => {
    for (const source of ["spec.json", "./spec.json", "specs/api.json", "/tmp/workspace/spec.json"]) {
      const synced = syncOpenApiResource(
        { resource_id: "probe", source, ops: ["echo"], fetch_remote: false },
        specWithServer("https://api.example.com"),
      );
      expect(synced.resource_id).toBe("probe");
      expect(synced.ops.map((op) => op.op_id)).toEqual(["echo"]);
    }
  });
  test("local spec may declare loopback or relative servers; private servers stay blocked", () => {
    for (const serverUrl of ["http://127.0.0.1:8080", "http://localhost:8080", "/v1"]) {
      expect(
        codeOf(() =>
          syncOpenApiResource({ resource_id: "probe", source: "spec.json", ops: ["echo"], fetch_remote: false }, specWithServer(serverUrl)),
        ),
      ).toBe("NO_ERROR");
    }
    expect(
      codeOf(() =>
        syncOpenApiResource(
          { resource_id: "probe", source: "spec.json", ops: ["echo"], fetch_remote: false },
          specWithServer("http://169.254.169.254"),
        ),
      ),
    ).toBe(DiagCode.E_IO_SSRF);
  });
  test("fetched spec URLs stay SSRF-guarded", () => {
    for (const source of ["http://127.0.0.1/spec.json", "https://169.254.169.254/spec.json", "http://api.example.com/spec.json"]) {
      expect(
        codeOf(() =>
          syncOpenApiResource(
            { resource_id: "probe", source, ops: ["echo"], fetch_remote: true },
            specWithServer("https://api.example.com"),
          ),
        ),
      ).toBe(DiagCode.E_IO_SSRF);
    }
  });
});
